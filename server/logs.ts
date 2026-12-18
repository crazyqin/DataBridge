import { transaction, type Db } from './db.ts'
import { bad, HttpError, notFound } from './errors.ts'
import { cursor } from './input.ts'
import { parse, stringify } from './json.ts'
import { DetailError, encodeDetail, parseDetail } from './log-codec.ts'
import type { ExternalAuthTrace } from './auth-diagnostics.ts'
import type { CallRequestTrace } from './request-diagnostics.ts'

export interface LogEntry {
  requestId: string
  /** null for a call that matched no API. */
  tenantId: number | null
  at: string
  apiId: number | null
  mode: string | null
  elapsedMs: number
  rowCount: number
  ok: boolean
  error: string | null
  externalAuthTrace?: ExternalAuthTrace
  requestTrace?: CallRequestTrace
  /** The administrator whose test in the API editor this was (self-service SQL tests are logged); absent for calls. */
  testBy?: string
}

/** Whose calls an administrator sees; unrouted adds the calls that matched no API. */
export interface LogView { tenantId: number; unrouted: boolean }

/** origin: CALL for calls of open APIs, TEST for tests in the API editor. */
export interface LogQuery { apiId?: string; ok?: string; from?: string; to?: string; before?: string; limit?: string; origin?: string }

function instant(value: string, label: string): string {
  const time = new Date(value)
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value) || Number.isNaN(time.getTime())) throw bad(`${label}需要带时区的 ISO 8601 时间`)
  return time.toISOString()
}

/**
 * For verifications logged before 2.2.2, which do not record whose identity service it was: the owner of the service
 * the API uses now (1.11 and 1.12 stored a shared service's details in full). With l the request_log row.
 */
export const LEGACY_OWNER = `(SELECT c.tenant_id FROM api p JOIN connection c ON c.id = p.auth_connection_id WHERE p.id = l.api_id)`

/**
 * A logged verification with its owner: as recorded, else as LEGACY_OWNER finds it, else unknown. Calls through
 * another tenant's shared service from 2.0 to 2.2.1 were stored as their outcome only (outcomeOnly, before it marked
 * them): without an owner, redacted (calls were logged with redacted: false then) and with nothing else kept. They
 * are marked as withheld rather than shown as a request that was never sent.
 */
export function withOwner(detail: string | Uint8Array, legacyOwner: number | null): ExternalAuthTrace {
  const trace = parseDetail(detail, parse) as unknown as ExternalAuthTrace
  if (trace.ownerTenantId !== undefined) return trace
  const reduced = trace.redacted === true && trace.request === null && trace.response === null && !trace.checks.length
  return { ...trace, ...(legacyOwner !== null ? { ownerTenantId: legacyOwner } : {}), ...(reduced ? { detailsHidden: true } : {}) }
}

export class Logs {
  private readonly db: Db

  constructor(db: Db) {
    this.db = db
  }

  /** The logs a view covers: the tenant's calls, and for platform administrators also calls that matched no API. */
  private scope(view: LogView, column = 'tenant_id'): { sql: string; args: number[] } {
    return { sql: view.unrouted ? `(${column} = ? OR ${column} IS NULL)` : `${column} = ?`, args: [view.tenantId] }
  }

  /** Aggregate all recorded calls in the last 24 hours, independent of list pagination; tests in the editor are not calls. */
  stats(view: LogView) {
    const end = Date.now()
    const from = new Date(end - 86_400_000).toISOString(), to = new Date(end).toISOString()
    const scope = this.scope(view)
    const counts = this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed
      FROM request_log WHERE ${scope.sql} AND at >= ? AND at <= ? AND test_by IS NULL`).get(...scope.args, from, to) as { total: number; failed: number }
    return { from, to, ...counts }
  }

  write(entry: LogEntry) {
    transaction(this.db, () => {
      const result = this.db.prepare(`INSERT INTO request_log (tenant_id, request_id, at, api_id, mode, elapsed_ms, row_count, ok, error, method, path, status, api_name,
        test_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.tenantId, entry.requestId, entry.at, entry.apiId, entry.mode, Math.round(entry.elapsedMs),
        entry.rowCount, entry.ok ? 1 : 0, entry.error, entry.requestTrace?.method ?? null, entry.requestTrace?.path ?? null, entry.requestTrace?.status ?? null,
        entry.requestTrace?.api?.name ?? null, entry.testBy ?? null)
      // Details are compressed in the same transaction (well under a millisecond each), so a call and its details are
      // stored together or not at all, and nothing waits in memory to be written.
      if (entry.externalAuthTrace) this.db.prepare('INSERT INTO request_auth_log (log_id, detail) VALUES (?, ?)')
        .run(result.lastInsertRowid, encodeDetail(stringify(entry.externalAuthTrace)))
      if (entry.requestTrace) this.db.prepare('INSERT INTO request_detail_log (log_id, detail) VALUES (?, ?)')
        .run(result.lastInsertRowid, encodeDetail(stringify(entry.requestTrace)))
    })
  }

  /** Newest first; pass the last item's id as `before` to get the next page. */
  list(view: LogView, query: LogQuery) {
    const scope = this.scope(view)
    const where: string[] = [scope.sql]
    const args: (string | number)[] = [...scope.args]
    // Before 2.1.3 the ID of a deleted API could be given to a new one; calls from before an API existed are not its own.
    if (query.apiId) {
      where.push("api_id = ? AND at >= coalesce((SELECT created_at FROM api WHERE id = ?), '')")
      args.push(Number(query.apiId), Number(query.apiId))
    }
    if (query.ok === 'true' || query.ok === 'false') { where.push('ok = ?'); args.push(query.ok === 'true' ? 1 : 0) }
    if (query.origin === 'CALL') where.push('test_by IS NULL')
    if (query.origin === 'TEST') where.push('test_by IS NOT NULL')
    if (query.from) { where.push('at >= ?'); args.push(instant(query.from, '开始时间')) }
    if (query.to) { where.push('at <= ?'); args.push(instant(query.to, '结束时间')) }
    const { before, limit } = cursor(query as Record<string, string | undefined>, 500, 100)
    if (before !== undefined) { where.push('id < ?'); args.push(before) }
    if (args.some(arg => typeof arg === 'number' && !Number.isSafeInteger(arg))) throw bad('查询条件无效')
    // The page's rows are chosen first: SQLite works out the columns of every matching row before it sorts, and the
    // API name is read from each call's details (about 6 KB), so over a month of calls this would take seconds.
    // Calls logged before 2.4.0 have the API name only in their details, which are then still text.
    const items = this.db.prepare(`SELECT id, request_id AS requestId, at, api_id AS apiId, mode, elapsed_ms AS elapsedMs,
      row_count AS rowCount, ok = 1 AS ok, error, method, path, status, request_expired AS requestExpired, auth_expired AS authExpired, test_by AS testBy,
      coalesce(api_name, (SELECT CASE WHEN typeof(detail) = 'text' THEN json_extract(detail, '$.api.name') END
        FROM request_detail_log WHERE log_id = request_log.id)) AS apiName,
      EXISTS (SELECT 1 FROM request_auth_log WHERE log_id = request_log.id) AS hasExternalAuth,
      EXISTS (SELECT 1 FROM request_detail_log WHERE log_id = request_log.id) AS hasRequest
      FROM request_log WHERE id IN (SELECT id FROM request_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?)
      ORDER BY id DESC`).all(...args, limit + 1) as (Omit<LogEntry, 'externalAuthTrace' | 'requestTrace' | 'ok'> & {
        id: number; ok: number; hasExternalAuth: number; hasRequest: number; method: string | null; path: string | null; status: number | null
        /** The API's name when it was called; null for calls that matched none and for logs that kept no details. */
        apiName: string | null
        requestExpired: number; authExpired: number; testBy: string | null
      })[]
    return {
      items: items.slice(0, limit).map(item => ({ ...item, ok: item.ok === 1, hasExternalAuth: item.hasExternalAuth === 1, hasRequest: item.hasRequest === 1,
        requestExpired: item.requestExpired === 1, authExpired: item.authExpired === 1 })),
      nextBefore: items.length > limit ? items[limit - 1].id : null,
    }
  }

  externalAuthDetail(view: LogView, logId: number): ExternalAuthTrace {
    const scope = this.scope(view, 'l.tenant_id')
    const row = this.db.prepare(`SELECT a.detail, ${LEGACY_OWNER} AS legacyOwner FROM request_auth_log a JOIN request_log l ON l.id = a.log_id
      WHERE a.log_id = ? AND ${scope.sql}`).get(logId, ...scope.args) as { detail: string | Uint8Array; legacyOwner: number | null } | undefined
    if (!row) throw notFound('该日志没有外部身份验证详情')
    try {
      return withOwner(row.detail, row.legacyOwner)
    } catch (error) {
      if (error instanceof DetailError) throw new HttpError(422, error.message)
      throw error
    }
  }

  /**
   * A call's details. Details that cannot be read back affect only this call: the error says so instead. requestExpired
   * and authExpired tell details removed by the retention settings from details that were never recorded.
   */
  detail(view: LogView, logId: number) {
    const scope = this.scope(view, 'l.tenant_id')
    const row = this.db.prepare(`SELECT d.detail AS request, a.detail AS externalAuth, ${LEGACY_OWNER} AS legacyOwner,
      l.request_expired AS requestExpired, l.auth_expired AS authExpired FROM request_log l
      LEFT JOIN request_detail_log d ON d.log_id = l.id LEFT JOIN request_auth_log a ON a.log_id = l.id
      WHERE l.id = ? AND ${scope.sql}`)
      .get(logId, ...scope.args) as { request: string | Uint8Array | null; externalAuth: string | Uint8Array | null; legacyOwner: number | null
        requestExpired: number; authExpired: number } | undefined
    if (!row) throw notFound('调用日志不存在')
    const read = <T>(value: string | Uint8Array | null, decode: (value: string | Uint8Array) => T): { value: T | null; error: string | null } => {
      if (value === null) return { value: null, error: null }
      try {
        return { value: decode(value), error: null }
      } catch (error) {
        if (error instanceof DetailError) return { value: null, error: error.message }
        throw error
      }
    }
    const request = read(row.request, value => parseDetail(value, parse) as unknown as CallRequestTrace)
    const externalAuth = read(row.externalAuth, value => withOwner(value, row.legacyOwner))
    return { request: request.value, externalAuth: externalAuth.value, requestError: request.error, externalAuthError: externalAuth.error,
      requestExpired: row.requestExpired === 1 && row.request === null, authExpired: row.authExpired === 1 && row.externalAuth === null }
  }
}
