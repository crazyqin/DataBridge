import type { Db } from './db.ts'
import { bad } from './errors.ts'

export interface AuditEntry {
  at: string
  username: string
  action: string
  target: string | null
  method: string
  path: string
  status: number
  ok: boolean
  error: string | null
  client: string | null
  requestId: string
}

export interface AuditQuery { username?: string; before?: string; limit?: string }

/** What an audited admin route works on; the name is read from the database so the record stays readable after deletes. */
export type AuditResource = 'api' | 'datasource' | 'connection' | 'project' | 'key' | 'user' | 'export'

const NAMED: Partial<Record<AuditResource, { label: string; sql: string }>> = {
  api: { label: '接口', sql: 'SELECT name FROM api WHERE id = ?' },
  datasource: { label: '数据源', sql: 'SELECT name FROM datasource WHERE id = ?' },
  connection: { label: '连接', sql: 'SELECT name FROM connection WHERE id = ?' },
  project: { label: '项目', sql: 'SELECT name FROM project WHERE id = ?' },
  key: { label: '调用密钥', sql: 'SELECT name FROM api_key WHERE id = ?' },
}

export class Audit {
  private readonly db: Db

  constructor(db: Db) {
    this.db = db
  }

  /** A readable label such as 接口 #12「订单查询」; rowKey adds the stored row being edited. */
  describe(resource: AuditResource, id: string | undefined, rowKey?: string): string | null {
    if (id === undefined) return null
    if (resource === 'user') return `用户 ${id}`
    if (resource === 'export') return `导出 ${id}`
    const { label, sql } = NAMED[resource]!
    const row = /^\d{1,15}$/.test(id) ? this.db.prepare(sql).get(Number(id)) as { name: string } | undefined : undefined
    const target = row ? `${label} #${id}「${row.name}」` : `${label} #${id}`
    return rowKey === undefined ? target : `${target} · 行 ${rowKey}`
  }

  write(entry: AuditEntry) {
    this.db.prepare(`INSERT INTO audit_log (at, username, action, target, method, path, status, ok, error, client, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.at, entry.username.slice(0, 100), entry.action, entry.target,
      entry.method, entry.path.slice(0, 2000), entry.status, entry.ok ? 1 : 0, entry.error, entry.client, entry.requestId)
  }

  /** Newest first; pass the last item's id as `before` to get the next page. */
  list(query: AuditQuery) {
    const where: string[] = []
    const args: (string | number)[] = []
    if (query.username) { where.push('username = ?'); args.push(query.username) }
    if (query.before) {
      if (!/^\d{1,15}$/.test(query.before)) throw bad('查询条件无效')
      where.push('id < ?')
      args.push(Number(query.before))
    }
    const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500)
    const items = this.db.prepare(`SELECT id, at, username, action, target, method, path, status, ok = 1 AS ok, error, client,
      request_id AS requestId FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC LIMIT ?`).all(...args, limit) as unknown as (Omit<AuditEntry, 'ok'> & { id: number; ok: number })[]
    return {
      items: items.map(item => ({ ...item, ok: item.ok === 1 })),
      nextBefore: items.length === limit ? items[items.length - 1].id : null,
    }
  }

  prune(retentionDays: number) {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString()
    this.db.prepare('DELETE FROM audit_log WHERE at < ?').run(cutoff)
  }
}
