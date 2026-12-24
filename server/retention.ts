import { writePause } from './checkpoint.ts'
import type { Config } from './config.ts'
import { now, transaction, type Db } from './db.ts'
import { bad, conflict } from './errors.ts'
import { integer } from './input.ts'
import type { JsonObject } from './json.ts'
import { Worker } from 'node:worker_threads'
import type { CompressedBatch } from './log-worker.ts'

/** How long each kind of record is kept, in days. */
export interface LogSettingValues {
  /** Calls themselves (request_log): time, API, result, duration, rows, error. */
  requestDays: number
  /** Request and response details of successful calls, and of failed ones. */
  successDetailDays: number
  failureDetailDays: number
  /** Identity verification details. */
  authDetailDays: number
  syncDays: number
  auditDays: number
  /**
   * Calls of SQL APIs, and tests of them in the editor, with their request details (the statement, who ran it and how
   * it ended): an audit record of what was read; requestDays and the detail periods do not apply to them. 0 keeps
   * them for good. Identity verification details of these calls still go after authDetailDays.
   */
  sqlDays: number
}

interface SettingRow {
  request_days: number; success_detail_days: number; failure_detail_days: number; auth_detail_days: number
  sync_days: number; audit_days: number; sql_days: number; version: number; updated_at: string | null
}

const DAY = 86_400_000
/** Calls of SQL APIs are an audit record; kept for ten years unless a platform administrator chooses otherwise. */
const SQL_DAYS = 3650
const cutoff = (days: number) => new Date(Date.now() - days * DAY).toISOString()
/** Whether a retention of next days (0: for good) keeps less than one of current days. */
const shorter = (next: number, current: number) => next !== 0 && (current === 0 || next < current)

/**
 * Retention settings of call logs, call details, sync history and operation records, changed by platform
 * administrators. On first start they are filled in from LOG_RETENTION_DAYS and AUDIT_RETENTION_DAYS: an upgraded
 * installation keeps every kind of record as long as before, so nothing is removed earlier than it used to be; a new
 * one keeps details of successful calls and identity verification for 7 days. Calls of SQL APIs are kept for 3650 days
 * unless changed, or for good.
 */
export class LogSettings {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  ensure(config: Config) {
    if (this.db.prepare('SELECT 1 FROM log_setting WHERE id = 1').get()) return
    const days = config.logRetentionDays
    const fresh = !this.db.prepare('SELECT 1 FROM admin LIMIT 1').get() && !this.db.prepare('SELECT 1 FROM request_log LIMIT 1').get()
    const values: LogSettingValues = fresh
      ? { requestDays: days, successDetailDays: Math.min(7, days), failureDetailDays: Math.min(30, days), authDetailDays: Math.min(7, days),
          syncDays: Math.min(30, days), auditDays: config.auditRetentionDays, sqlDays: SQL_DAYS }
      : { requestDays: days, successDetailDays: days, failureDetailDays: days, authDetailDays: days, syncDays: days, auditDays: config.auditRetentionDays,
          sqlDays: SQL_DAYS }
    this.db.prepare(`INSERT INTO log_setting (id, request_days, success_detail_days, failure_detail_days, auth_detail_days, sync_days, audit_days, sql_days)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)`).run(values.requestDays, values.successDetailDays, values.failureDetailDays, values.authDetailDays,
      values.syncDays, values.auditDays, values.sqlDays)
  }

  get(): LogSettingValues & { version: number; updatedAt: string | null } {
    const row = this.db.prepare('SELECT * FROM log_setting WHERE id = 1').get() as unknown as SettingRow
    return { requestDays: row.request_days, successDetailDays: row.success_detail_days, failureDetailDays: row.failure_detail_days,
      authDetailDays: row.auth_detail_days, syncDays: row.sync_days, auditDays: row.audit_days, sqlDays: row.sql_days,
      version: row.version, updatedAt: row.updated_at }
  }

  /**
   * Saves the settings. Shortening how long SQL calls are kept (or ending keeping them for good) removes audit
   * records at the next cleanup, so it needs confirmSqlShorten: true, which the page sends after asking.
   */
  save(input: JsonObject) {
    const days = (key: string, label: string) => integer(input, key, label, 1, 3650)
    const values: LogSettingValues = {
      requestDays: days('requestDays', '调用基础日志保留天数'),
      successDetailDays: days('successDetailDays', '成功调用详情保留天数'),
      failureDetailDays: days('failureDetailDays', '失败调用详情保留天数'),
      authDetailDays: days('authDetailDays', '身份验证详情保留天数'),
      syncDays: days('syncDays', '同步历史保留天数'),
      auditDays: days('auditDays', '操作审计日志保留天数'),
      sqlDays: integer(input, 'sqlDays', '自助 SQL 审计记录保留天数（0 为永久保留）', 0, 3650),
    }
    // Details belong to a call; they go with it at the latest.
    if (Math.max(values.successDetailDays, values.failureDetailDays, values.authDetailDays) > values.requestDays) {
      throw bad('详情的保留天数不能超过调用基础日志的保留天数')
    }
    if (shorter(values.sqlDays, this.get().sqlDays) && input.confirmSqlShorten !== true) {
      throw bad('缩短自助 SQL 审计记录的保留期限后，超出期限的记录会在下一次清理时删除且无法恢复，请确认后再保存')
    }
    const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    const changed = this.db.prepare(`UPDATE log_setting SET request_days = ?, success_detail_days = ?, failure_detail_days = ?, auth_detail_days = ?,
      sync_days = ?, audit_days = ?, sql_days = ?, version = version + 1, updated_at = ? WHERE id = 1 AND version = ?`).run(values.requestDays,
      values.successDetailDays, values.failureDetailDays, values.authDetailDays, values.syncDays, values.auditDays, values.sqlDays, now(), version)
    if (changed.changes === 0) throw conflict('日志与存储设置已被修改，请刷新后再保存')
    return this.get()
  }
}

/** What a cleanup removed (or, for a preview, would remove). */
export interface CleanupCounts {
  /** Calls other than those of SQL APIs, which are counted in sqlRequests. */
  requests: number; successDetails: number; failureDetails: number; authDetails: number; syncs: number; audits: number; sqlRequests: number
}
const noCounts = (): CleanupCounts => ({ requests: 0, successDetails: 0, failureDetails: 0, authDetails: 0, syncs: 0, audits: 0, sqlRequests: 0 })

/** Calls of SQL APIs and tests of them, kept for sqlDays (see LogSettingValues); with l the request_log row. */
const SQL_CALL = "l.mode IS 'SQL'"

export interface CleanupState {
  running: boolean; trigger: 'SCHEDULED' | 'MANUAL' | null; stage: string | null
  startedAt: string | null; finishedAt: string | null; removed: CleanupCounts; error: string | null
}

export interface CompressionState {
  status: 'IDLE' | 'RUNNING' | 'PAUSED' | 'DONE' | 'FAILED'
  processed: number; total: number; bytesBefore: number; bytesAfter: number
  startedAt: string | null; updatedAt: string | null; finishedAt: string | null; error: string | null
}

const BATCH = 300

/**
 * Background work on the call logs, a small batch per transaction with writePause in between, so that neither
 * blocks requests nor fills the write-ahead log:
 *
 * - Cleanup removes calls, details, sync history and operation records past their retention, hourly and on request.
 *   Calls whose details it removes are marked, so the log can say they expired rather than that none were recorded.
 * - Compression rewrites details stored as text (all details from before 2.4.0) in compressed form. A worker with a
 *   read-only connection reads and compresses them, since reading several MB from a busy disk can take seconds; the
 *   main thread only writes the results. It runs only when a platform administrator starts it, can be paused and
 *   resumed, continues after a restart, and keeps count of the space before and after.
 */
export class LogMaintenance {
  private readonly db: Db
  private readonly settings: LogSettings
  private cleaning: Promise<void> | undefined
  private readonly cleanupState: CleanupState = { running: false, trigger: null, stage: null, startedAt: null, finishedAt: null, removed: noCounts(), error: null }
  private compressing: Promise<void> | undefined
  private pauseRequested = false
  private stopped = false

  constructor(db: Db, settings: LogSettings) {
    this.db = db
    this.settings = settings
    const last = this.db.prepare("SELECT result FROM background_job WHERE name = 'cleanup'").get() as { result: string | null } | undefined
    if (last?.result) {
      const result = JSON.parse(last.result) as CleanupState
      // Counts added since the cleanup ran read as none.
      Object.assign(this.cleanupState, result, { running: false, removed: { ...noCounts(), ...result.removed } })
    }
  }

  // ---- cleanup ----

  /** How many records a cleanup would remove now; counted through the time indexes, not by reading details. */
  preview(overrides: Partial<LogSettingValues> = {}): CleanupCounts {
    const values = { ...this.settings.get(), ...overrides }
    const count = (sql: string, ...args: (string | number)[]) => Number((this.db.prepare(sql).get(...args) as { n: number }).n)
    // Kept for good: a cutoff before any record.
    const requestCutoff = cutoff(values.requestDays), sqlCutoff = values.sqlDays === 0 ? '' : cutoff(values.sqlDays)
    // Details go only from calls that stay: other calls up to requestCutoff, those of SQL APIs up to sqlCutoff.
    const details = (table: string, flag: string, clause: string, days: number) => count(`SELECT count(*) AS n FROM request_log l
      WHERE l.at < ?1 AND l.at >= CASE WHEN ${SQL_CALL} THEN ?2 ELSE ?3 END ${clause} AND l.${flag} = 0
      AND EXISTS (SELECT 1 FROM ${table} d WHERE d.log_id = l.id)`, cutoff(days), sqlCutoff, requestCutoff)
    return {
      requests: count(`SELECT count(*) AS n FROM request_log l WHERE l.at < ? AND NOT ${SQL_CALL}`, requestCutoff),
      sqlRequests: count(`SELECT count(*) AS n FROM request_log l WHERE l.at < ? AND ${SQL_CALL}`, sqlCutoff),
      successDetails: details('request_detail_log', 'request_expired', `AND l.ok = 1 AND NOT ${SQL_CALL}`, values.successDetailDays),
      failureDetails: details('request_detail_log', 'request_expired', `AND l.ok = 0 AND NOT ${SQL_CALL}`, values.failureDetailDays),
      authDetails: details('request_auth_log', 'auth_expired', '', values.authDetailDays),
      syncs: count("SELECT count(*) AS n FROM sync_log WHERE started_at < ? AND status != 'RUNNING'", cutoff(values.syncDays)),
      audits: count('SELECT count(*) AS n FROM audit_log WHERE at < ?', cutoff(values.auditDays)),
    }
  }

  cleanupStatus(): CleanupState {
    return { ...this.cleanupState, removed: { ...this.cleanupState.removed } }
  }

  /** Starts a cleanup unless one runs; a manual request while one runs is refused. Resolves when it ends. */
  cleanup(trigger: 'SCHEDULED' | 'MANUAL'): Promise<void> {
    if (this.cleaning) {
      if (trigger === 'MANUAL') throw conflict('日志清理正在进行，请等待完成')
      return this.cleaning
    }
    Object.assign(this.cleanupState, { running: true, trigger, stage: '准备', startedAt: now(), finishedAt: null, removed: noCounts(), error: null })
    this.cleaning = this.runCleanup().catch(error => {
      this.cleanupState.error = (error as Error).message
      if (this.db.isOpen) console.error('Log cleanup failed:', error)
    }).finally(() => {
      Object.assign(this.cleanupState, { running: false, stage: null, finishedAt: now() })
      this.cleaning = undefined
      if (!this.db.isOpen) return
      this.db.prepare(`INSERT INTO background_job (name, status, updated_at, finished_at, result) VALUES ('cleanup', 'DONE', ?1, ?1, ?2)
        ON CONFLICT (name) DO UPDATE SET status = 'DONE', updated_at = ?1, finished_at = ?1, result = ?2`)
        .run(now(), JSON.stringify(this.cleanupStatus()))
    }).catch(error => console.error('Recording the log cleanup failed:', error)) // a full disk, say; the next one tries again
    return this.cleaning
  }

  private async runCleanup() {
    const values = this.settings.get()
    const removed = this.cleanupState.removed
    const stage = (name: string) => { this.cleanupState.stage = name }
    // Calls past their retention, oldest first; their details go with them (ON DELETE CASCADE). Calls of SQL APIs
    // have their own period, usually far longer.
    const removeCalls = async (sqlCalls: boolean, before: string) => {
      const oldest = this.db.prepare(`DELETE FROM request_log WHERE id IN (SELECT id FROM request_log l WHERE l.at < ? AND ${sqlCalls ? '' : 'NOT'} ${SQL_CALL}
        ORDER BY l.id LIMIT ?)`)
      for (;;) {
        if (this.stopped) return
        const changes = Number(oldest.run(before, BATCH).changes)
        if (sqlCalls) removed.sqlRequests += changes
        else removed.requests += changes
        if (changes < BATCH) break
        await writePause(this.db)
      }
    }
    stage('调用基础日志')
    await removeCalls(false, cutoff(values.requestDays))
    stage('自助 SQL 审计记录')
    if (values.sqlDays !== 0) await removeCalls(true, cutoff(values.sqlDays))
    if (this.stopped) return
    // Details of the remaining calls, in call order up to the most recent cutoff.
    stage('调用详情')
    const success = cutoff(values.successDetailDays), failure = cutoff(values.failureDetailDays), auth = cutoff(values.authDetailDays)
    const latest = [success, failure, auth].sort().at(-1)!
    const next = this.db.prepare(`SELECT id, at, ok, request_expired AS requestExpired, auth_expired AS authExpired, ${SQL_CALL} AS sqlCall
      FROM request_log l WHERE id > ? ORDER BY id LIMIT ?`)
    const expire = (table: string, flag: string, ids: number[]) => {
      if (!ids.length) return 0
      const list = ids.join(',')
      this.db.exec(`UPDATE request_log SET ${flag} = 1 WHERE id IN (SELECT log_id FROM ${table} WHERE log_id IN (${list}))`)
      return Number(this.db.prepare(`DELETE FROM ${table} WHERE log_id IN (${list})`).run().changes)
    }
    for (let after = 0; ;) {
      if (this.stopped) return
      const rows = next.all(after, BATCH) as { id: number; at: string; ok: number; requestExpired: number; authExpired: number; sqlCall: number }[]
      if (!rows.length) break
      transaction(this.db, () => {
        // The request details of an SQL API's call hold the statement: they stay as long as the call.
        removed.successDetails += expire('request_detail_log', 'request_expired',
          rows.filter(row => row.ok === 1 && !row.sqlCall && !row.requestExpired && row.at < success).map(row => row.id))
        removed.failureDetails += expire('request_detail_log', 'request_expired',
          rows.filter(row => row.ok === 0 && !row.sqlCall && !row.requestExpired && row.at < failure).map(row => row.id))
        removed.authDetails += expire('request_auth_log', 'auth_expired', rows.filter(row => !row.authExpired && row.at < auth).map(row => row.id))
      })
      after = rows.at(-1)!.id
      if (rows.at(-1)!.at >= latest) break
      await writePause(this.db)
    }
    stage('同步历史与操作审计')
    removed.syncs += Number(this.db.prepare("DELETE FROM sync_log WHERE started_at < ? AND status != 'RUNNING'").run(cutoff(values.syncDays)).changes)
    // A pending candidate waits for an administrator's decision however old it is.
    this.db.prepare("DELETE FROM directory_sync WHERE started_at < ? AND status NOT IN ('RUNNING', 'PENDING')").run(cutoff(values.syncDays))
    removed.audits += Number(this.db.prepare('DELETE FROM audit_log WHERE at < ?').run(cutoff(values.auditDays)).changes)
  }

  // ---- compression of details stored as text ----

  compressionStatus(): CompressionState {
    const row = this.db.prepare("SELECT * FROM background_job WHERE name = 'compress'").get() as Record<string, unknown> | undefined
    const total = Number((this.db.prepare('SELECT count(*) AS n FROM request_log').get() as { n: number }).n)
    if (!row) return { status: 'IDLE', processed: 0, total, bytesBefore: 0, bytesAfter: 0, startedAt: null, updatedAt: null, finishedAt: null, error: null }
    const processed = Number((this.db.prepare('SELECT count(*) AS n FROM request_log WHERE id <= ?').get(row.cursor as number) as { n: number }).n)
    return { status: row.status as CompressionState['status'], processed, total, bytesBefore: Number(row.bytes_before), bytesAfter: Number(row.bytes_after),
      startedAt: row.started_at as string | null, updatedAt: row.updated_at as string | null, finishedAt: row.finished_at as string | null,
      error: row.error as string | null }
  }

  /** Starts or resumes compressing; after it finished, starts over (only details still stored as text are rewritten). */
  startCompression() {
    if (this.compressing) return this.compressionStatus()
    const time = now()
    this.db.prepare(`INSERT INTO background_job (name, status, started_at, updated_at) VALUES ('compress', 'RUNNING', ?1, ?1)
      ON CONFLICT (name) DO UPDATE SET status = 'RUNNING', error = NULL, finished_at = NULL, updated_at = ?1,
        cursor = CASE WHEN status = 'DONE' THEN 0 ELSE cursor END,
        bytes_before = CASE WHEN status = 'DONE' THEN 0 ELSE bytes_before END,
        bytes_after = CASE WHEN status = 'DONE' THEN 0 ELSE bytes_after END,
        started_at = CASE WHEN status = 'DONE' THEN ?1 ELSE coalesce(started_at, ?1) END`).run(time)
    this.run()
    return this.compressionStatus()
  }

  /** Stops after the current batch; startCompression continues where it stopped. */
  async pauseCompression() {
    if (!this.compressing) {
      this.db.prepare("UPDATE background_job SET status = 'PAUSED', updated_at = ? WHERE name = 'compress' AND status = 'RUNNING'").run(now())
      return this.compressionStatus()
    }
    this.pauseRequested = true
    await this.compressing
    return this.compressionStatus()
  }

  /** Resumes compression a restart interrupted. */
  resume() {
    const row = this.db.prepare("SELECT status FROM background_job WHERE name = 'compress'").get() as { status: string } | undefined
    if (row?.status === 'RUNNING') this.run()
  }

  private run() {
    this.pauseRequested = false
    this.compressing = this.compress().catch(error => {
      if (!this.db.isOpen) return
      console.error('Compressing call details failed:', error)
      this.db.prepare("UPDATE background_job SET status = 'FAILED', error = ?, updated_at = ? WHERE name = 'compress'").run((error as Error).message, now())
    }).catch(error => console.error('Recording the failed compression failed:', error))
      .finally(() => { this.compressing = undefined })
  }

  private async compress() {
    const worker = new Worker(new URL('./log-worker.ts', import.meta.url), { workerData: { dbFile: this.db.location()! } })
    const failed = new Promise<never>((_, reject) => {
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('压缩线程意外退出')))
    })
    failed.catch(() => {})
    const next = (after: number) => Promise.race([failed, new Promise<CompressedBatch>(resolve => {
      worker.once('message', resolve)
      worker.postMessage({ after, limit: BATCH })
    })]).then(result => {
      if ('error' in result) throw new Error(String((result as { error: string }).error))
      return result
    })
    const job = () => this.db.prepare("SELECT cursor FROM background_job WHERE name = 'compress'").get() as { cursor: number }
    // The detail is replaced only if it is still the text compressed: details are never changed, but they can go.
    const replace = Object.fromEntries((['request_detail_log', 'request_auth_log'] as const).map(table => [table,
      this.db.prepare(`UPDATE ${table} SET detail = ? WHERE log_id = ? AND typeof(detail) = 'text' AND octet_length(detail) = ?`)]))
    const name = this.db.prepare('UPDATE request_log SET api_name = ? WHERE id = ? AND api_name IS NULL')
    const save = this.db.prepare(`UPDATE background_job SET cursor = ?, bytes_before = bytes_before + ?, bytes_after = bytes_after + ?, updated_at = ?
      WHERE name = 'compress'`)
    try {
      for (;;) {
        if (this.stopped || !this.db.isOpen) return
        if (this.pauseRequested) {
          this.db.prepare("UPDATE background_job SET status = 'PAUSED', updated_at = ? WHERE name = 'compress'").run(now())
          return
        }
        const batch = await next(job().cursor)
        if (batch.last === null) break
        let before = 0, after = 0
        transaction(this.db, () => {
          for (const item of batch.items) {
            if (item.apiName !== null) name.run(item.apiName, item.id)
            if (item.packed && replace[item.table].run(item.packed, item.id, item.bytes).changes) {
              before += item.bytes
              after += item.packed.byteLength
            }
          }
          save.run(batch.last, before, after, now())
        })
        await writePause(this.db)
      }
      this.db.prepare("UPDATE background_job SET status = 'DONE', finished_at = ?1, updated_at = ?1 WHERE name = 'compress'").run(now())
    } finally {
      worker.removeAllListeners('exit')
      await worker.terminate()
    }
  }

  async close() {
    this.stopped = true
    await Promise.all([this.cleaning, this.compressing])
  }
}
