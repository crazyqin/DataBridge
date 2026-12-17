import { closeSync, openSync, readSync, statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Db } from './db.ts'
import { HttpError } from './errors.ts'

const MiB = 1024 * 1024

/**
 * The write-ahead log as SQLite's own index of it (the -shm file) describes it. logBytes is what was written since the
 * log last started over, pendingBytes the part of that not yet copied back into the database, fileBytes the size of
 * the -wal file, which keeps its length when the log starts over (up to journal_size_limit).
 */
export interface WalState { logBytes: number; pendingBytes: number; fileBytes: number }

/**
 * Log lengths at which large writes slow down. Below paced a large write follows the copying one pass behind (see
 * settle). Above it, it waits for everything to be copied, so that the next commit starts the log over; how long
 * depends on the length. The log only gets long when a reader keeps an old snapshot (a long export or backup) or the
 * disk cannot keep up.
 */
export const WAL_LIMITS = { paced: 16 * MiB, slowed: 64 * MiB, paused: 256 * MiB }
/** The longest a large write waits per transaction in each band, in milliseconds. */
export const WAL_WAITS = { paced: 1000, slowed: 5000 }

export interface CheckpointOptions {
  /** How often an idle log is checked; large writes wake the thread when they need a pass. */
  idleMs?: number
  /** A wake not answered for this long means the thread hangs. */
  stallMs?: number
  workerUrl?: URL
  restartDelayMs?: number
  /** Restarts allowed in an hour; after that, commits checkpoint until the service restarts. */
  maxRestarts?: number
  /** Large writes pause while less disk space than this is free. */
  minFreeBytes?: number
  /** The longest a large write pauses for a long log or a full disk before it fails. */
  maxPauseMs?: number
  limits?: typeof WAL_LIMITS
  waits?: typeof WAL_WAITS
}

/** What a large write spent waiting and the longest log it saw; filled in by writePause. */
export interface WriteStats { waitMs: number; walPeakBytes: number }

export type CheckpointState = 'running' | 'restarting' | 'fallback' | 'stopped'

const checkpointers = new WeakMap<Db, Checkpointer>()

/**
 * Checkpoints the write-ahead log on a thread of its own. SQLite otherwise does it in the commit that takes the log
 * past 1000 pages, on the main thread: copying 4 MB back into the database and syncing it held every request up for
 * hundreds of milliseconds, and through a large snapshot sync, which commits every few milliseconds, for minutes.
 *
 * Large writes call writePause between their transactions. After each, the write wakes the thread and waits for the
 * pass that copies it, so it stays one transaction ahead of the copying: passes stay small, the log starts over often
 * (only a commit that finds all of it copied starts it over), and while the write waits, requests have the event loop.
 * Measured on a 200,000-row sync, this was both faster and kinder to concurrent calls than writing on until the log is
 * long (16 MiB) and then waiting for all of it. Once the log is long anyway (see WAL_LIMITS), the write waits for all
 * of it to be copied. If the thread exits or hangs, every waiting write is let go at once and commits checkpoint again
 * until the thread is back.
 */
export class Checkpointer {
  readonly status = {
    state: 'running' as CheckpointState,
    passes: 0, lastPassAt: null as string | null, lastPassMs: 0, lastPassPages: 0,
    restarts: 0, lastError: null as string | null, waiting: 0, warnings: 0,
  }
  private readonly db: Db
  private readonly dbFile: string
  private readonly options: Required<Omit<CheckpointOptions, 'workerUrl'>> & { workerUrl: URL }
  private readonly pageSize: number
  private worker?: Worker
  /** When the outstanding wake was sent; 0 when none is. Wakes are not sent twice before a pass answers. */
  private wakeSentAt = 0
  /** When the last pass found pages it could not copy and copied nothing new (a reader holds them); 0 otherwise. */
  private heldSince = 0
  private wakeTimer?: NodeJS.Timeout
  private readonly listeners = new Set<() => void>()
  private readonly watchdog: NodeJS.Timeout
  private restartTimer?: NodeJS.Timeout
  private restartTimes: number[] = []
  private shm?: number
  private freeAt = 0
  private free = Number.POSITIVE_INFINITY
  private warnedAt = 0
  private stopping = false

  constructor(db: Db, dbFile: string, options: CheckpointOptions = {}) {
    this.db = db
    this.dbFile = dbFile
    this.options = {
      idleMs: 1000, stallMs: 30_000, restartDelayMs: 5000, maxRestarts: 3, minFreeBytes: 1024 * MiB, maxPauseMs: 10 * 60_000,
      limits: WAL_LIMITS, waits: WAL_WAITS, workerUrl: new URL('./checkpoint-worker.ts', import.meta.url), ...options,
    }
    this.pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size)
    // The log file is cut back to 16 MiB when it starts over, so a log that once grew does not stay big.
    db.exec('PRAGMA journal_size_limit = 16777216')
    checkpointers.set(db, this)
    this.start()
    this.watchdog = setInterval(() => this.checkStall(), 1000)
    this.watchdog.unref()
  }

  /** Whether the thread is checkpointing; otherwise commits do. */
  get active() {
    return this.worker !== undefined && this.status.state === 'running'
  }

  private start() {
    const worker = new Worker(this.options.workerUrl, { workerData: { dbFile: this.dbFile, idleMs: this.options.idleMs } })
    // The thread never keeps the process running, except while a write waits for it (see nextPass).
    worker.unref()
    this.worker = worker
    this.wakeSentAt = 0
    worker.on('message', (pass: { log: number; checkpointed: number; ms: number }) => {
      if (worker !== this.worker) return
      this.wakeSentAt = 0
      const held = pass.checkpointed < pass.log && pass.checkpointed === this.status.lastPassPages
      this.heldSince = held ? this.heldSince || Date.now() : 0
      Object.assign(this.status, { passes: this.status.passes + 1, lastPassAt: new Date().toISOString(), lastPassMs: Math.round(pass.ms),
        lastPassPages: pass.checkpointed })
      this.notify()
    })
    worker.on('error', error => {
      this.status.lastError = error.message
      console.error('WAL checkpoint thread failed:', error)
    })
    worker.on('exit', code => {
      if (worker !== this.worker) return
      this.worker = undefined
      if (this.stopping) return this.notify()
      this.status.lastError ??= `WAL checkpoint thread exited (code ${code})`
      this.fallBack()
    })
    this.db.exec('PRAGMA wal_autocheckpoint = 0')
    this.status.state = 'running'
  }

  /** Commits checkpoint again, every waiting write goes ahead, and the thread is restarted unless that keeps failing. */
  private fallBack() {
    if (this.db.isOpen) this.db.exec('PRAGMA wal_autocheckpoint = 1000')
    this.notify()
    const hour = Date.now() - 3600_000
    this.restartTimes = this.restartTimes.filter(time => time > hour)
    if (this.restartTimes.length >= this.options.maxRestarts) {
      this.status.state = 'fallback'
      console.error('WAL checkpoint thread keeps failing; commits checkpoint until the service restarts')
      return
    }
    console.error('WAL checkpoint thread stopped; commits checkpoint until it is restarted')
    this.status.state = 'restarting'
    this.restartTimes.push(Date.now())
    this.restartTimer = setTimeout(() => {
      if (this.stopping || !this.db.isOpen) return
      this.status.restarts++
      this.start()
    }, this.options.restartDelayMs)
    this.restartTimer.unref()
  }

  /** A thread that leaves a wake unanswered is given up: it may be stuck in a disk sync. */
  private checkStall() {
    if (!this.worker || !this.wakeSentAt || Date.now() - this.wakeSentAt < this.options.stallMs) return
    const worker = this.worker
    this.worker = undefined
    this.status.lastError = `WAL checkpoint thread did not respond for ${Math.round(this.options.stallMs / 1000)} s`
    console.error(this.status.lastError)
    this.fallBack()
    void worker.terminate()
  }

  /**
   * Asks for a pass now, unless one was asked for and has not answered yet. While a reader holds pages back, passes
   * copy nothing: then at most one is asked for every 100 ms instead of one after the other.
   */
  wake() {
    if (!this.worker || this.wakeSentAt || this.wakeTimer) return
    const wait = this.heldSince ? 100 - (Date.now() - Date.parse(this.status.lastPassAt!)) : 0
    if (wait > 0) {
      this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; this.wake() }, wait)
      this.wakeTimer.unref()
      return
    }
    this.wakeSentAt = Date.now()
    this.worker.postMessage('wake')
  }

  private notify() {
    for (const listener of [...this.listeners]) listener()
  }

  /** Resolves after the next pass, when the thread stops, or after timeoutMs. */
  private nextPass(timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        this.listeners.delete(done)
        if (!this.listeners.size) this.worker?.unref()
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      this.listeners.add(done)
      this.worker?.ref()
    })
  }

  /** The log as the -shm file describes it (see the WAL-index format in SQLite's documentation). */
  wal(): WalState {
    const fileBytes = (() => {
      try { return statSync(`${this.dbFile}-wal`).size } catch { return 0 }
    })()
    try {
      if (this.shm === undefined) this.shm = openSync(`${this.dbFile}-shm`, 'r')
      const header = Buffer.alloc(136)
      for (let attempt = 0; ; attempt++) {
        if (readSync(this.shm, header, 0, 136, 0) < 136) throw new Error('short read')
        // The header is kept twice; they differ only while a commit is changing it.
        const frames = header.readUInt32LE(16), copied = header.readUInt32LE(96)
        if ((frames !== header.readUInt32LE(64) || copied > frames) && attempt < 3) continue
        return { logBytes: frames * this.pageSize, pendingBytes: Math.max(0, frames - copied) * this.pageSize, fileBytes }
      }
    } catch {
      if (this.shm !== undefined) closeSync(this.shm)
      this.shm = undefined
      return { logBytes: fileBytes, pendingBytes: fileBytes, fileBytes }
    }
  }

  /** Free space on the disk of the database, checked at most every five seconds. */
  freeBytes(): number {
    if (Date.now() - this.freeAt > 5000) {
      this.freeAt = Date.now()
      try {
        const disk = statfsSync(dirname(this.dbFile))
        this.free = Number(disk.bavail) * Number(disk.bsize)
      } catch {
        this.free = Number.POSITIVE_INFINITY
      }
    }
    return this.free
  }

  /** See writePause. */
  async settle(stats?: WriteStats) {
    const started = performance.now()
    this.status.waiting++
    try {
      for (let followed = false; ; followed = true) {
        if (!this.active || this.stopping) return
        const wal = this.wal()
        if (stats) stats.walPeakBytes = Math.max(stats.walPeakBytes, wal.logBytes)
        if (wal.pendingBytes > 0) this.wake()
        const { limits, waits } = this.options
        const lowDisk = this.freeBytes() < this.options.minFreeBytes
        // Everything is copied: the next commit starts the log over.
        if (!lowDisk && wal.pendingBytes === 0) return
        // A short log: one pass behind is enough. While a reader holds pages back, passes copy nothing to follow; the
        // write still rests for about a transaction's time, so that requests keep half of the main thread.
        if (!lowDisk && wal.logBytes < limits.paced) {
          if (followed) return
          if (this.heldSince) {
            await this.nextPass(15)
            return
          }
          await this.nextPass(waits.paced)
          continue
        }
        const limit = lowDisk || wal.logBytes >= limits.paused ? this.options.maxPauseMs
          : wal.logBytes >= limits.slowed ? waits.slowed : waits.paced
        const waited = performance.now() - started
        if (lowDisk || wal.logBytes >= limits.slowed) this.warn(lowDisk, wal)
        if (waited >= limit) {
          if (lowDisk) throw new HttpError(507, '磁盘剩余空间不足，已停止批量写入，原有数据保持不变')
          if (wal.logBytes >= limits.paused) throw new HttpError(503, '数据库日志长时间无法回写（可能有长时间的读取），已停止批量写入，原有数据保持不变')
          // A reader holds the rest back: the write goes on, slowed down by this wait.
          return
        }
        await this.nextPass(Math.min(200, limit - waited))
      }
    } finally {
      this.status.waiting--
      if (stats) stats.waitMs += performance.now() - started
    }
  }

  private warn(lowDisk: boolean, wal: WalState) {
    if (Date.now() - this.warnedAt < 60_000) return
    this.warnedAt = Date.now()
    this.status.warnings++
    console.warn(lowDisk
      ? `Free disk space is below ${Math.round(this.options.minFreeBytes / MiB)} MiB; large writes are paused`
      : `The write-ahead log holds ${Math.round(wal.logBytes / MiB)} MiB, ${Math.round(wal.pendingBytes / MiB)} MiB not yet copied back; large writes are slowed down`)
  }

  /** Stops the thread; the last connection to close checkpoints what is left. */
  async stop() {
    this.stopping = true
    clearInterval(this.watchdog)
    clearTimeout(this.restartTimer)
    clearTimeout(this.wakeTimer)
    checkpointers.delete(this.db)
    const worker = this.worker
    this.notify()
    if (worker) {
      const exited = new Promise(resolve => worker.once('exit', resolve))
      worker.ref()
      worker.postMessage('stop')
      // A thread stuck in a disk sync does not read the message.
      const timer = setTimeout(() => void worker.terminate(), 2000)
      await exited
      clearTimeout(timer)
    }
    this.worker = undefined
    this.status.state = 'stopped'
    if (this.shm !== undefined) closeSync(this.shm)
    this.shm = undefined
    if (this.db.isOpen) this.db.exec('PRAGMA wal_autocheckpoint = 1000')
  }
}

export const checkpointerOf = (db: Db) => checkpointers.get(db)

/**
 * Between the transactions of a large write (snapshot syncs, index builds, cleanups): lets requests run, has the log
 * copied back alongside, and slows the write down only while the log is long or the disk nearly full. Throws when that
 * lasts too long, so the write fails and leaves the data it was replacing in place.
 */
export async function writePause(db: Db, stats?: WriteStats) {
  await new Promise<void>(resolve => setImmediate(resolve))
  await checkpointers.get(db)?.settle(stats)
}
