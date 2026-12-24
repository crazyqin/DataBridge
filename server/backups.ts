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
const STAGES: Record<string, string> = { copy: '正在复制数据库', check: '正在检查完整性', archive: '正在打包' }

export interface BackupOptions {
  /** The longest a backup may take before its worker is stopped. */
  timeoutMs?: number
  workerUrl?: URL
}

/** What the worker reports when its archive is written. */
interface Finished {
  snapshotAt: string; schemaVersion: number; check: string; ok: boolean
  dbBytes: number; dbSha256: string; archiveBytes: number; archiveSha256: string
}

/** The names of finished archives (their time is in it) and of what is still being written. */
const ARCHIVE = /^databridge-backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{8}\.tar\.gz$/
const PARTIAL = /^\..+\.partial$/

/**
 * Online backups for platform administrators: while the service runs, a worker copies the database through SQLite's
 * backup API from one read snapshot (never the live files), checks the copy (quick_check, or integrity_check on
 * request), and archives it with secret.key, a manifest and restore instructions in DATA_DIR/backups/online.
 *
 * Only backups whose check passed are kept as READY, the newest three of them. A backup whose check failed is
 * recorded as FAILED with the check's report, sizes and SHA-256, and its archive is deleted: it does not take the place
 * of a good one. One backup runs at a time; however it ends (finished, failed to start, worker error or exit,
 * timeout, archiving failed), its files are cleaned up and the next one can start. Restoring stays a manual step
 * (RESTORE.txt in the archive).
 */
export class Backups {
  private readonly db: Db
  private readonly config: Config
  private readonly root: string
  private readonly options: Required<BackupOptions>
  private worker?: Worker
  /** Set before the first await of start and cleared when that backup has ended, whichever way. */
  private busy = false

  constructor(db: Db, config: Config, options: BackupOptions = {}) {
    this.db = db
    this.config = config
    this.root = join(config.dataDir, 'backups', 'online')
    this.options = { timeoutMs: 60 * 60 * 1000, workerUrl: new URL('./backup-worker.ts', import.meta.url), ...options }
  }

  /**
   * After a restart: brings the records in line with the archives. They differ after a crash, and after a backup was
   * restored: the restored database knows only the backups finished before it was copied, and itself as still running.
   * An archive gets its name only once it is complete and checked, so one without a record is a good backup and is
   * listed again; only what an interrupted backup left behind is removed.
   */
  async initialize() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const names = await readdir(this.root)
    for (const name of names) if (PARTIAL.test(name)) await rm(join(this.root, name), { recursive: true, force: true })
    const archives = new Map(names.flatMap(name => {
      const stamp = ARCHIVE.exec(name)
      return stamp ? [[name, `${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}.000Z`] as const] : []
    }))
    const records = this.db.prepare("SELECT id, filename, status FROM db_backup WHERE status != 'FAILED'").all() as { id: number; filename: string; status: string }[]
    for (const { id, filename, status } of records) {
      const present = archives.delete(filename)
      if (status === 'RUNNING' && present) this.found(id, filename)
      else if (status === 'RUNNING') this.lost(id, '服务重启，备份中断')
      else if (!present) this.lost(id, '备份文件已不存在')
    }
    for (const [filename, createdAt] of archives) {
      this.found(Number(this.db.prepare(`INSERT INTO db_backup (filename, status, check_mode, created_at, created_by) VALUES (?, 'READY', 'quick', ?, '（恢复后重新登记）')`)
        .run(filename, createdAt).lastInsertRowid), filename)
    }
  }

  private found(id: number, filename: string) {
    this.db.prepare(`UPDATE db_backup SET status = 'READY', stage = NULL, finished_at = coalesce(finished_at, created_at), check_result = coalesce(check_result, 'ok'),
      check_ok = 1, archive_bytes = ? WHERE id = ?`).run(statSync(join(this.root, filename)).size, id)
  }

  private lost(id: number, error: string) {
    this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = ?, finished_at = ? WHERE id = ?").run(error, now(), id)
  }

  list(): Backup[] {
    return (this.db.prepare('SELECT * FROM db_backup ORDER BY created_at DESC, id DESC LIMIT 20').all() as Record<string, unknown>[]).map(row => this.toBackup(row))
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

  /** Starts a backup unless one runs (409). The copy needs about the database's size free, the archive less. */
  async start(check: 'quick' | 'full', username: string): Promise<Backup> {
    // Taken before anything is awaited, so that two requests at once cannot both start one.
    if (this.busy) throw conflict('已有备份正在进行，请等待完成')
    this.busy = true
    let id: number | undefined
    let directory: string | undefined
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      const size = statSync(this.config.dbFile).size + (existsSync(`${this.config.dbFile}-wal`) ? statSync(`${this.config.dbFile}-wal`).size : 0)
      const disk = statfsSync(this.root)
      if (Number(disk.bavail) * Number(disk.bsize) < size * 2 + 512 * 1024 * 1024) throw new HttpError(507, '磁盘剩余空间不足，无法生成备份（需要约两倍数据库大小）')
      const stamp = now().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
      const filename = `databridge-backup-${stamp}-${randomUUID().slice(0, 8)}.tar.gz`
      directory = join(this.root, `.${filename}.partial`)
      id = Number(this.db.prepare(`INSERT INTO db_backup (filename, status, stage, check_mode, created_at, created_by) VALUES (?, 'RUNNING', 'copy', ?, ?, ?)`)
        .run(filename, check, now(), username).lastInsertRowid)
      await mkdir(directory, { mode: 0o700 })
      this.run(id, filename, directory, check)
      return this.get(id)
    } catch (error) {
      // Nothing runs: the record, if made, fails with the reason, and the lock is free again.
      if (id !== undefined && this.db.isOpen) {
        this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = ?, finished_at = ? WHERE id = ?")
          .run(`备份未能开始：${(error as Error).message}`, now(), id)
      }
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
      this.busy = false
      throw error
    }
  }

  /** Runs the worker; every way it ends leads to end(), once, when the worker has exited. */
  private run(id: number, filename: string, directory: string, check: 'quick' | 'full') {
    const worker = new Worker(this.options.workerUrl, { workerData: { dbFile: this.config.dbFile, directory, filename, secretKey: this.config.secretKey, check } })
    this.worker = worker
    let finished: Finished | undefined
    let failure: string | undefined
    const timer = setTimeout(() => {
      failure = `备份超过 ${Math.round(this.options.timeoutMs / 60_000)} 分钟未完成，已停止`
      void worker.terminate()
    }, this.options.timeoutMs)
    timer.unref()
    worker.on('message', (message: { type: string; stage?: string } & Partial<Finished>) => {
      if (message.type === 'progress' && this.db.isOpen) {
        try {
          this.db.prepare('UPDATE db_backup SET stage = ? WHERE id = ?').run(message.stage!, id)
        } catch (error) {
          console.error('Recording the backup stage failed:', error) // a full disk, say: the backup itself reports it
        }
      }
      if (message.type === 'ready') finished = message as Finished
    })
    worker.on('error', error => { failure ??= `备份失败：${error.message}` })
    worker.on('exit', () => {
      clearTimeout(timer)
      this.worker = undefined
      void this.end(id, filename, directory, finished, failure)
        .catch(error => console.error('Recording the end of a backup failed:', error)).finally(() => { this.busy = false })
    })
  }

  /** Records how a backup ended, keeps its archive only if it is good, and removes what it left behind. */
  private async end(id: number, filename: string, directory: string, finished: Finished | undefined, failure: string | undefined) {
    try {
      if (!this.db.isOpen) return
      if (!finished || failure) {
        this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = ?, finished_at = ? WHERE id = ?")
          .run(failure ?? '备份未完成，请检查磁盘空间后重试', now(), id)
        return
      }
      const app = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
      const details = [now(), finished.snapshotAt, finished.schemaVersion, app.version, finished.check, finished.ok ? 1 : 0,
        finished.dbBytes, finished.dbSha256, finished.archiveBytes, finished.archiveSha256]
      if (!finished.ok) {
        // A copy that fails its check is no backup: its archive goes, the report stays for diagnosis.
        this.db.prepare(`UPDATE db_backup SET status = 'FAILED', stage = NULL, finished_at = ?, snapshot_at = ?, schema_version = ?, app_version = ?,
          check_result = ?, check_ok = ?, db_bytes = ?, db_sha256 = ?, archive_bytes = ?, archive_sha256 = ?, error = ? WHERE id = ?`)
          .run(...details, `完整性检查未通过，备份包已删除：${finished.check.split('\n')[0].slice(0, 200)}`, id)
        return
      }
      await rename(join(directory, filename), join(this.root, filename))
      // Cleaned up before the backup shows as READY.
      await rm(directory, { recursive: true, force: true })
      this.db.prepare(`UPDATE db_backup SET status = 'READY', stage = NULL, finished_at = ?, snapshot_at = ?, schema_version = ?, app_version = ?,
        check_result = ?, check_ok = ?, db_bytes = ?, db_sha256 = ?, archive_bytes = ?, archive_sha256 = ? WHERE id = ?`).run(...details, id)
      await this.prune()
    } catch (error) {
      if (this.db.isOpen) {
        this.db.prepare("UPDATE db_backup SET status = 'FAILED', stage = NULL, error = ?, finished_at = ? WHERE id = ?")
          .run(`备份未能保存：${(error as Error).message}`, now(), id)
      }
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Keeps the newest three good backups; older ones are deleted with their records. Failed ones do not count. */
  private async prune() {
    // Records first, in the same turn as the new backup became READY, so the list never shows more than three.
    const old = this.db.prepare("SELECT id, filename FROM db_backup WHERE status = 'READY' AND check_ok = 1 ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?")
      .all(KEPT) as { id: number; filename: string }[]
    for (const backup of old) this.db.prepare('DELETE FROM db_backup WHERE id = ?').run(backup.id)
    for (const backup of old) await rm(join(this.root, backup.filename), { force: true })
    // Records of failed backups (they hold no files) are kept for the newest 20 entries.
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
    return this.busy ? this.list().filter(backup => backup.status === 'RUNNING') : []
  }

  async close() {
    await this.worker?.terminate()
  }
}
