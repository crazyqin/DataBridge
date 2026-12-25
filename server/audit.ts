import type { Channel } from './api-versions.ts'
import type { Db } from './db.ts'
import { cursor } from './input.ts'

export interface AuditEntry {
  /** null for sign-ins, accounts, tenants and complete exports. */
  tenantId: number | null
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
  /** AGENT: made by an agent acting for the account, with the staff number its owner was identified by. */
  channel?: Channel
  staffNo?: string | null
}

export interface AuditQuery { username?: string; before?: string; limit?: string }

/** What an audited admin route works on; the name is read from the database so the record stays readable after deletes. */
export type AuditResource = 'api' | 'datasource' | 'connection' | 'project' | 'rule-set' | 'key' | 'user' | 'export' | 'tenant' | 'member'

const NAMED: Partial<Record<AuditResource, { label: string; table: string }>> = {
  api: { label: '接口', table: 'api' },
  datasource: { label: '数据源', table: 'datasource' },
  connection: { label: '连接', table: 'connection' },
  project: { label: '项目', table: 'project' },
  'rule-set': { label: '授权规则集', table: 'access_rule_set' },
  key: { label: '调用密钥', table: 'api_key' },
  tenant: { label: '租户', table: 'tenant' },
}

export class Audit {
  private readonly db: Db

  constructor(db: Db) {
    this.db = db
  }

  /** A readable label such as 接口 #12「订单查询」; rowKey adds the stored row being edited. */
  describe(resource: AuditResource, tenantId: number | null, id: string | undefined, rowKey?: string): string | null {
    if (id === undefined) return null
    if (resource === 'user') return `用户 ${id}`
    if (resource === 'member') return `成员 ${id}`
    if (resource === 'export') return `导出 ${id}`
    const { label, table } = NAMED[resource]!
    // Within the acting tenant: a record must not reveal what another tenant's ID is called.
    const row = !/^\d{1,15}$/.test(id) ? undefined : table === 'tenant'
      ? this.db.prepare('SELECT name FROM tenant WHERE id = ?').get(Number(id)) as { name: string } | undefined
      : this.db.prepare(`SELECT name FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), tenantId) as { name: string } | undefined
    const target = row ? `${label} #${id}「${row.name}」` : `${label} #${id}`
    return rowKey === undefined ? target : `${target} · 行 ${rowKey}`
  }

  write(entry: AuditEntry) {
    this.db.prepare(`INSERT INTO audit_log (tenant_id, at, username, action, target, method, path, status, ok, error, client, request_id, channel, staff_no)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.tenantId, entry.at, entry.username.slice(0, 100), entry.action, entry.target,
      entry.method, entry.path.slice(0, 2000), entry.status, entry.ok ? 1 : 0, entry.error, entry.client, entry.requestId,
      entry.channel ?? 'WEB', entry.staffNo ?? null)
  }

  /**
   * Newest first; pass the last item's id as `before` to get the next page. A tenant's view shows the tenant's
   * records; the platform view (tenantId null) shows everything.
   */
  list(tenantId: number | null, query: AuditQuery) {
    const where: string[] = []
    const args: (string | number)[] = []
    if (tenantId !== null) { where.push('tenant_id = ?'); args.push(tenantId) }
    if (query.username) { where.push('username = ?'); args.push(query.username) }
    const { before, limit } = cursor(query as Record<string, string | undefined>, 500, 100)
    if (before !== undefined) { where.push('id < ?'); args.push(before) }
    const items = this.db.prepare(`SELECT id, tenant_id AS tenantId, at, username, action, target, method, path, status, ok = 1 AS ok, error, client,
      request_id AS requestId, channel, staff_no AS staffNo FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC LIMIT ?`).all(...args, limit + 1) as unknown as (Omit<AuditEntry, 'ok'> & { id: number; ok: number })[]
    return {
      items: items.slice(0, limit).map(item => ({ ...item, ok: item.ok === 1 })),
      nextBefore: items.length > limit ? items[limit - 1].id : null,
    }
  }

}
