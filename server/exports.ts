import { randomUUID } from 'node:crypto'
import { existsSync, statfsSync, statSync } from 'node:fs'
import { mkdir, open, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Worker } from 'node:worker_threads'
import type { Config } from './config.ts'
import { conflict, HttpError, notFound } from './errors.ts'

export interface ExportJob {
  /** null for a complete export of the platform. */
  tenantId: number | null
  id: string; filename: string; status: 'RUNNING' | 'READY' | 'FAILED'
  stage: string; detail: string; createdAt: string; expiresAt: string | null
  bytes?: number; sha256?: string; snapshotAt?: string; tableCounts?: Record<string, number>; error?: string
}
interface Task { job: ExportJob; directory: string; worker?: Worker; timer?: NodeJS.Timeout; timedOut?: boolean }
const OWNED_DIRECTORY = /^[0-9a-f]{8}-[0-9a-f-]{27}$/
const RETENTION_MS = 60 * 60 * 1000
const TIMEOUT_MS = 30 * 60 * 1000
/** Free space an export leaves on the disk: above the 1 GiB below which syncs pause (see Checkpointer), so that it never holds them up. */
const KEEP_FREE_BYTES = 1536 * 1024 * 1024
export const LOW_DISK = '磁盘剩余空间不足，无法完成导出，请清理磁盘后重试'
export function freeBytes(path: string): number {
  const disk = statfsSync(path)
  return Number(disk.bavail) * Number(disk.bsize)
}

/** Whose data an export holds: one tenant's, or with null everything (platform administrators). */
export type ExportOwner = { tenantId: number; code: string } | null
/** Tenant exports running at once; each owner runs one at a time, and the complete export is never held up by tenants. */
const MAX_TENANT_RUNNING = 3

/** Background exports, one at a time per owner; download files expire and never enter the static web root. */
export class Exports {
  private readonly config: Config
  private readonly root: string
  private readonly keepFreeBytes: number
  private readonly tasks = new Map<string, Task>()
  private initialization?: Promise<void>
  private closing = false

  constructor(config: Config, options: { keepFreeBytes?: number } = {}) {
    this.config = config
    this.root = join(config.dataDir, '.exports')
    this.keepFreeBytes = options.keepFreeBytes ?? KEEP_FREE_BYTES
  }

  initialize() {
    return this.initialization ??= (async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      // A process restart invalidates the in-memory jobs; remove only our previous job directories.
      for (const name of await readdir(this.root)) if (OWNED_DIRECTORY.test(name)) await rm(join(this.root, name), { recursive: true, force: true })
    })()
  }

  private owned(owner: ExportOwner) {
    return [...this.tasks.values()].filter(task => task.job.tenantId === (owner?.tenantId ?? null))
  }
  list(owner: ExportOwner): ExportJob[] { return this.owned(owner).map(task => ({ ...task.job })).reverse() }
  /** Exports of every owner running now, for the monitor. */
  running() {
    return [...this.tasks.values()].filter(task => task.job.status === 'RUNNING')
      .map(({ job }) => ({ id: job.id, tenantId: job.tenantId, stage: job.stage, detail: job.detail, createdAt: job.createdAt }))
  }

  /** Another owner's job is reported as missing. */
  private task(owner: ExportOwner, id: string) {
    const task = this.tasks.get(id)
    if (!task || task.job.tenantId !== (owner?.tenantId ?? null) || task.job.expiresAt && Date.parse(task.job.expiresAt) <= Date.now()) {
      throw notFound('导出任务不存在或已过期，请重新生成')
    }
    return task
  }
  get(owner: ExportOwner, id: string): ExportJob { return { ...this.task(owner, id).job } }

  async start(owner: ExportOwner): Promise<ExportJob> {
    await this.initialize()
    if (this.closing) throw new HttpError(503, '服务正在关闭，请稍后重试')
    if (this.owned(owner).some(task => task.job.status === 'RUNNING')) throw conflict('已有导出正在进行，请等待完成或取消后重试')
    if (owner && [...this.tasks.values()].filter(task => task.job.status === 'RUNNING' && task.job.tenantId !== null).length >= MAX_TENANT_RUNNING) {
      throw new HttpError(503, '导出任务较多，请稍后重试')
    }
    // The first step copies the database; how much its rows take as text shows only while they are written, so the
    // worker keeps checking and gives up before the disk is short.
    const size = (file: string) => existsSync(file) ? statSync(file).size : 0
    if (freeBytes(this.root) < this.keepFreeBytes + size(this.config.dbFile) + size(`${this.config.dbFile}-wal`)) throw new HttpError(507, LOW_DISK)
    // Reserve the running slot before any await, including directory creation.
    const id = randomUUID(), createdAt = new Date().toISOString()
    const stamp = createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    const task: Task = { directory: join(this.root, id), job: { tenantId: owner?.tenantId ?? null, id, createdAt, expiresAt: null, status: 'RUNNING',
      filename: owner ? `databridge-${owner.code}-export-${stamp}-${id.slice(0, 8)}.tar.gz` : `databridge-export-${stamp}-${id.slice(0, 8)}.tar.gz`,
      stage: 'snapshot', detail: owner ? '正在准备租户数据导出' : '正在准备完整导出' } }
    this.tasks.set(id, task)
    try {
      // Keep at most three jobs per owner, removing the oldest completed one when necessary.
      while (this.owned(owner).length > 3) {
        const oldest = this.owned(owner).find(item => item.job.status !== 'RUNNING')!
        await this.discard(oldest.job.id)
      }
      await mkdir(task.directory, { mode: 0o700 })
      if (this.closing || !this.tasks.has(id)) { await rm(task.directory, { recursive: true, force: true }); throw new Error('Export cancelled') }
      const worker = new Worker(new URL('./export-worker.ts', import.meta.url), { workerData: {
        dbFile: this.config.dbFile, directory: task.directory, secretKey: this.config.secretKey, tenantId: owner?.tenantId ?? null,
        timezone: this.config.timezone, logRetentionDays: this.config.logRetentionDays, filename: task.job.filename,
        keepFreeBytes: this.keepFreeBytes,
      } })
      task.worker = worker
      // The exit handler reports the failure, so it knows the termination was a timeout.
      task.timer = setTimeout(() => {
        task.timedOut = true
        void worker.terminate()
      }, TIMEOUT_MS).unref()
      worker.on('message', (message: { type: string; stage: string; detail: string; bytes: number; sha256: string; snapshotAt: string; tableCounts: Record<string, number> }) => {
        if (!this.tasks.has(id) || task.job.status !== 'RUNNING') return
        if (message.type === 'progress') { task.job.stage = message.stage; task.job.detail = message.detail }
        if (message.type === 'ready') {
          Object.assign(task.job, { status: 'READY', stage: 'ready', detail: '导出完成，可以下载', bytes: message.bytes,
            sha256: message.sha256, snapshotAt: message.snapshotAt, tableCounts: message.tableCounts })
          this.expire(task)
        }
      })
      worker.on('error', error => { void this.fail(task, error.message === LOW_DISK ? LOW_DISK : '导出失败，请检查磁盘空间和配置数据后重试') })
      worker.on('exit', () => {
        task.worker = undefined
        if (task.job.status === 'RUNNING') void this.fail(task, task.timedOut ? '导出超时，请检查数据规模和磁盘空间后重试' : '导出未完成，请重新生成')
      })
    } catch {
      await this.fail(task, '无法创建导出任务，请检查磁盘空间和目录权限后重试')
    }
    return { ...task.job }
  }

  private expire(task: Task) {
    if (task.timer) clearTimeout(task.timer)
    task.job.expiresAt = new Date(Date.now() + RETENTION_MS).toISOString()
    task.timer = setTimeout(() => { void this.discard(task.job.id) }, RETENTION_MS).unref()
  }
  private async fail(task: Task, error: string) {
    if (!this.tasks.has(task.job.id) || task.job.status !== 'RUNNING') return
    Object.assign(task.job, { status: 'FAILED', stage: 'failed', detail: error, error })
    this.expire(task)
    await rm(task.directory, { recursive: true, force: true }).catch(() => {})
  }

  async download(owner: ExportOwner, id: string) {
    const task = this.task(owner, id)
    if (task.job.status !== 'READY') throw conflict('导出尚未完成，请等待完成后下载')
    const handle = await open(join(task.directory, task.job.filename), 'r').catch(() => { throw notFound('导出文件已失效，请重新生成') })
    return { job: { ...task.job }, stream: Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array> }
  }

  async remove(owner: ExportOwner, id: string) {
    this.task(owner, id)
    await this.discard(id)
  }

  private async discard(id: string) {
    const task = this.tasks.get(id)
    if (!task) return
    this.tasks.delete(id)
    if (task.timer) clearTimeout(task.timer)
    await task.worker?.terminate()
    await rm(task.directory, { recursive: true, force: true })
  }

  async close() {
    this.closing = true
    await this.initialization?.catch(() => {})
    await Promise.all([...this.tasks.keys()].map(id => this.discard(id)))
  }
}
