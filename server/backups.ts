import { randomUUID } from 'node:crypto'
import { existsSync, statfsSync, statSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Worker } from 'node:worker_threads'
import type { Config } from './config.ts'
import { now, type Db } from './db.ts'
import { conflict, HttpError, notFound } from './errors.ts'

export interface Backup {
  id: number; filename: string; status: 'RUNNING' | 'READY' | 'FAILED'; stage: string | null; check: 'quick' | 'full'
  createdAt: string; finishedAt: string | null; snapshotAt: string | null; createdBy: string
  schemaVersion: number | null; appVersion: string | null; checkResult: string | null; checkOk: boolean | null
  dbBytes: number | null; dbSha256: string | null; archiveBytes: number | null; archiveSha256: string | null; error: string | null
}

const KEPT = 3
const TIMEOUT_MS = 60 * 60 * 1000
const STAGES: Record<string, string> = { copy: '正在复制数据库', check: '正在检查完整性', archive: '正在打包' }

/**
 * Online backups for platform administrators: while the service runs, a worker copies the database through SQLite's
 * backup API from one read snapshot (never the live files), checks the copy (quick_check, or integrity_check on
 * request), and archives it with secret.key, a manifest and restore instructions in DATA_DIR/backups/online. The
 * newest three are kept; a failed one leaves no files. Restoring stays a manual step (RESTORE.txt in the archive).
 */
export class Backups {
  private readonly db: Db
  private readonly config: Config
  private readonly root: string
  private worker?: Worker

  constructor(db: Db, config: Config) {
    this.db = db
    this.config = config
    this.root = join(config.dataDir, 'backups', 'online')
  }

  /** After a restart: an interrupted backup failed, and its files go. */
  async initialize() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = '服务重启，备份中断', finished_at = ? WHERE status = 'RUNNING'").run(now())
    const kept = new Set((this.db.prepare("SELECT filename FROM db_backup WHERE status = 'READY'").all() as { filename: string }[]).map(row => row.filename))
    for (const name of await readdir(this.root)) if (!kept.has(name)) await rm(join(this.root, name), { recursive: true, force: true })
  }

  list(): Backup[] {
    return (this.db.prepare('SELECT * FROM db_backup ORDER BY id DESC LIMIT 20').all() as Record<string, unknown>[]).map(row => this.toBackup(row))
  }

  private toBackup(row: Record<string, unknown>): Backup {
    return {
      id: row.id as number, filename: row.filename as string, status: row.status as Backup['status'],
      stage: row.stage ? STAGES[row.stage as string] ?? (row.stage as string) : null, check: row.check_mode as Backup['check'],
      createdAt: row.created_at as string, finishedAt: row.finished_at as string | null, snapshotAt: row.snapshot_at as string | null,
      createdBy: row.created_by as string, schemaVersion: row.schema_version as number | null, appVersion: row.app_version as string | null,
      checkResult: row.check_result as string | null, checkOk: row.check_ok === null ? null : row.check_ok === 1,
      dbBytes: row.db_bytes as number | null, dbSha256: row.db_sha256 as string | null, archiveBytes: row.archive_bytes as number | null,
      archiveSha256: row.archive_sha256 as string | null, error: row.error as string | null,
    }
  }

  private get(id: number): Backup {
    const row = this.db.prepare('SELECT * FROM db_backup WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (!row) throw notFound('备份不存在')
    return this.toBackup(row)
  }

  /** Starts a backup unless one runs. The copy needs about the database's size free, the archive less. */
  async start(check: 'quick' | 'full', username: string): Promise<Backup> {
    if (this.worker) throw conflict('已有备份正在进行，请等待完成')
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const size = statSync(this.config.dbFile).size + (existsSync(`${this.config.dbFile}-wal`) ? statSync(`${this.config.dbFile}-wal`).size : 0)
    const disk = statfsSync(this.root)
    if (Number(disk.bavail) * Number(disk.bsize) < size * 2 + 512 * 1024 * 1024) throw new HttpError(507, '磁盘剩余空间不足，无法生成备份（需要约两倍数据库大小）')
    const stamp = now().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    const filename = `databridge-backup-${stamp}-${randomUUID().slice(0, 8)}.tar.gz`
    const directory = join(this.root, `.${filename}.partial`)
    const id = Number(this.db.prepare(`INSERT INTO db_backup (filename, status, stage, check_mode, created_at, created_by) VALUES (?, 'RUNNING', 'copy', ?, ?, ?)`)
      .run(filename, check, now(), username).lastInsertRowid)
    await mkdir(directory, { mode: 0o700 })
    const worker = new Worker(new URL('./backup-worker.ts', import.meta.url), { workerData: { dbFile: this.config.dbFile, directory, filename,
      secretKey: this.config.secretKey, check } })
    this.worker = worker
    let finished = false
    const timer = setTimeout(() => void worker.terminate(), TIMEOUT_MS)
    timer.unref()
    const fail = async (error: string) => {
      if (finished) return
      finished = true
      if (this.db.isOpen) this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = ?, finished_at = ? WHERE id = ?").run(error, now(), id)
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
    worker.on('message', async (message: { type: string; stage?: string } & Record<string, unknown>) => {
      if (message.type === 'progress') {
        this.db.prepare('UPDATE db_backup SET stage = ? WHERE id = ?').run(message.stage!, id)
        return
      }
      finished = true
      await rename(join(directory, filename), join(this.root, filename))
      await rm(directory, { recursive: true, force: true })
      const app = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
      this.db.prepare(`UPDATE db_backup SET status = 'READY', stage = NULL, finished_at = ?, snapshot_at = ?, schema_version = ?, app_version = ?,
        check_result = ?, check_ok = ?, db_bytes = ?, db_sha256 = ?, archive_bytes = ?, archive_sha256 = ? WHERE id = ?`).run(now(),
        message.snapshotAt as string, message.schemaVersion as number, app.version, message.check as string, message.ok ? 1 : 0,
        message.dbBytes as number, message.dbSha256 as string, message.archiveBytes as number, message.archiveSha256 as string, id)
      await this.prune()
    })
    worker.on('error', error => void fail(`备份失败：${error.message}`))
    worker.on('exit', () => {
      clearTimeout(timer)
      this.worker = undefined
      void fail('备份未完成，请检查磁盘空间后重试')
    })
    return this.get(id)
  }

  /** Keeps the newest backups that are ready; older archives are deleted with their records. */
  private async prune() {
    const old = this.db.prepare("SELECT id, filename FROM db_backup WHERE status = 'READY' ORDER BY id DESC LIMIT -1 OFFSET ?").all(KEPT) as { id: number; filename: string }[]
    for (const backup of old) {
      await rm(join(this.root, backup.filename), { force: true })
      this.db.prepare('DELETE FROM db_backup WHERE id = ?').run(backup.id)
    }
    this.db.prepare("DELETE FROM db_backup WHERE status = 'FAILED' AND id NOT IN (SELECT id FROM db_backup ORDER BY id DESC LIMIT 20)").run()
  }

  async download(id: number) {
    const backup = this.get(id)
    if (backup.status !== 'READY') throw conflict('备份尚未完成')
    const handle = await open(join(this.root, backup.filename), 'r').catch(() => { throw notFound('备份文件已不存在') })
    return { backup, stream: Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array> }
  }

  async remove(id: number) {
    const backup = this.get(id)
    if (backup.status === 'RUNNING') throw conflict('备份正在进行')
    await rm(join(this.root, backup.filename), { force: true })
    this.db.prepare('DELETE FROM db_backup WHERE id = ?').run(id)
  }

  /** Whether a backup runs, for the monitor. */
  running() {
    return this.worker ? this.list().filter(backup => backup.status === 'RUNNING') : []
  }

  async close() {
    await this.worker?.terminate()
  }
}
