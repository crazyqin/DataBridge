import { now, transaction, type Db } from './db.ts'
import { bad, conflict, notFound } from './errors.ts'
import { choice, integer, text } from './input.ts'
import type { JsonObject } from './json.ts'
import { insertAccount, type NewAccount } from './auth.ts'

/**
 * The names of those tenants that have members but no administrator among them; a change that leaves one so is undone.
 * Tenants being deleted are left out: their members go with them.
 */
export function unadministered(db: Db, tenantIds: number[]): string[] {
  const check = db.prepare(`SELECT name FROM tenant t WHERE id = ? AND status != 'DELETING'
    AND EXISTS (SELECT 1 FROM tenant_member WHERE tenant_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM tenant_member WHERE tenant_id = t.id AND role = 'ADMIN')`)
  return tenantIds.flatMap(id => (check.get(id) as { name: string } | undefined)?.name ?? [])
}

/** The tenant everything belonged to before tenants existed; its API paths need no tenant prefix. */
export const DEFAULT_TENANT = 1

export type TenantStatus = 'ACTIVE' | 'DISABLED' | 'DELETING'
export type TenantRole = 'ADMIN' | 'MEMBER'

export interface Tenant {
  id: number; code: string; name: string; status: TenantStatus; maxConcurrentQueries: number | null; maxConcurrentSql: number | null; version: number
  createdAt: string; updatedAt: string
}

/** Who is acting in which tenant; platform administrators act as tenant administrators everywhere. */
export interface Scope { tenantId: number; code: string; status: TenantStatus; role: TenantRole; platformAdmin: boolean }

export interface Member { username: string; staffNo: string | null; role: TenantRole; createdAt: string }
const memberSummary = `SELECT username, (SELECT staff_no FROM admin WHERE admin.username = tenant_member.username) AS staffNo, role,
  created_at AS createdAt FROM tenant_member`

const tenantSummary = `SELECT id, code, name, status, max_concurrent_queries AS maxConcurrentQueries,
  max_concurrent_sql AS maxConcurrentSql, version,
  created_at AS createdAt, updated_at AS updatedAt FROM tenant`
const CODE = /^[a-z][a-z0-9-]{1,31}$/
// Codes that would read as something else in a path or a URL.
const RESERVED = ['default', 'dataskill', 'admin', 'auth', 'open', 'api', 'apis', 'assets', 'static', 'healthz', 'tenant', 'tenants']

export class Tenants {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  list(): (Tenant & { apiCount: number; memberCount: number })[] {
    return this.db.prepare(`SELECT t.*, (SELECT count(*) FROM api WHERE tenant_id = t.id) AS apiCount,
      (SELECT count(*) FROM tenant_member WHERE tenant_id = t.id) AS memberCount
      FROM (${tenantSummary}) t ORDER BY t.id`).all() as unknown as (Tenant & { apiCount: number; memberCount: number })[]
  }

  get(id: number): Tenant {
    const tenant = this.db.prepare(tenantSummary + ' WHERE id = ?').get(id) as unknown as Tenant | undefined
    if (!tenant) throw notFound('租户不存在，请刷新列表')
    return tenant
  }

  /** The account as the browser needs it: whether it administers the platform and which tenants it can open. */
  account(username: string) {
    const row = this.db.prepare('SELECT platform_admin FROM admin WHERE username = ?').get(username) as { platform_admin: number } | undefined
    const platformAdmin = row?.platform_admin === 1
    const tenants = platformAdmin
      ? this.db.prepare(`SELECT id, code, name, status, 'ADMIN' AS role FROM tenant WHERE status != 'DELETING' ORDER BY id`).all()
      : this.db.prepare(`SELECT t.id, t.code, t.name, t.status, m.role FROM tenant t JOIN tenant_member m ON m.tenant_id = t.id
          WHERE m.username = ? AND t.status != 'DELETING' ORDER BY t.id`).all(username)
    return { username, platformAdmin, tenants: tenants as unknown as { id: number; code: string; name: string; status: TenantStatus; role: TenantRole }[] }
  }

  /** The user's scope in the tenant with this code, or undefined when it does not exist for them. */
  resolve(username: string, code: string): Scope | undefined {
    const row = this.db.prepare(`SELECT t.id, t.code, t.status, a.platform_admin,
      (SELECT role FROM tenant_member WHERE tenant_id = t.id AND username = a.username) AS role
      FROM tenant t, admin a WHERE t.code = ? AND a.username = ? AND t.status != 'DELETING'`).get(code, username) as
      { id: number; code: string; status: TenantStatus; platform_admin: number; role: TenantRole | null } | undefined
    if (!row || (!row.role && row.platform_admin !== 1)) return undefined
    return { tenantId: row.id, code: row.code, status: row.status, role: row.platform_admin === 1 ? 'ADMIN' : row.role!, platformAdmin: row.platform_admin === 1 }
  }

  isPlatformAdmin(username: string): boolean {
    return (this.db.prepare('SELECT platform_admin FROM admin WHERE username = ?').get(username) as { platform_admin: number } | undefined)?.platform_admin === 1
  }

  private settings(input: JsonObject) {
    return {
      name: text(input, 'name', '租户名称', { max: 100, pattern: /^[^\x00-\x1f\x7f]+$/ }),
      maxConcurrentQueries: input.maxConcurrentQueries == null ? null
        : integer(input, 'maxConcurrentQueries', '并发查询上限', 1, 10_000),
      maxConcurrentSql: input.maxConcurrentSql == null ? null
        : integer(input, 'maxConcurrentSql', '自助 SQL 并发上限', 1, 1000),
    }
  }

  /** Creates the tenant with its first administrator: an existing account (adminUsername) or a new one, all or nothing. */
  create(input: JsonObject, newAdmin?: NewAccount): Tenant {
    const code = text(input, 'code', '租户编码', { max: 32 })
    if (!CODE.test(code)) throw bad('租户编码需以小写字母开头，只含小写字母、数字和 -，长度 2 到 32 个字符')
    if (RESERVED.includes(code)) throw bad(`租户编码 ${code} 为系统保留`)
    const { name, maxConcurrentQueries, maxConcurrentSql } = this.settings(input)
    const adminUsername = input.adminUsername == null || input.adminUsername === '' ? null : text(input, 'adminUsername', '租户管理员', { max: 50 })
    if (adminUsername && newAdmin) throw bad('租户管理员请选择已有账号或新建账号，二者只能选一个')
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM tenant WHERE code = ?').get(code)) throw conflict('租户编码已存在')
      if (this.db.prepare('SELECT 1 FROM tenant WHERE name = ?').get(name)) throw conflict('租户名称已存在')
      // The code becomes the path prefix of the tenant's APIs, so no existing path may already start with it.
      if (this.db.prepare("SELECT 1 FROM api WHERE path = ? OR substr(path, 1, ?) = ?").get(`/open/${code}`, code.length + 7, `/open/${code}/`)) {
        throw conflict(`已有接口路径以 /open/${code} 开头，请换一个租户编码`)
      }
      const at = now()
      const id = Number(this.db.prepare('INSERT INTO tenant (code, name, max_concurrent_queries, max_concurrent_sql, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(code, name, maxConcurrentQueries, maxConcurrentSql, at, at).lastInsertRowid)
      if (newAdmin) insertAccount(this.db, newAdmin)
      if (newAdmin || adminUsername) this.insertMember(id, newAdmin?.username ?? adminUsername!, 'ADMIN')
      return this.get(id)
    })
  }

  update(id: number, input: JsonObject): Tenant {
    const { name, maxConcurrentQueries, maxConcurrentSql } = this.settings(input)
    return transaction(this.db, () => {
      if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== this.visible(id).version) throw conflict('租户已被修改，请刷新后再编辑')
      if (this.db.prepare('SELECT 1 FROM tenant WHERE name = ? AND id != ?').get(name, id)) throw conflict('租户名称已存在')
      this.db.prepare('UPDATE tenant SET name = ?, max_concurrent_queries = ?, max_concurrent_sql = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(name, maxConcurrentQueries, maxConcurrentSql, now(), id)
      return this.get(id)
    })
  }

  /** A tenant being deleted is gone as far as administration is concerned. */
  private visible(id: number): Tenant {
    const tenant = this.get(id)
    if (tenant.status === 'DELETING') throw notFound('租户正在删除')
    return tenant
  }

  setStatus(id: number, status: 'ACTIVE' | 'DISABLED'): Tenant {
    if (id === DEFAULT_TENANT) throw bad('默认空间不能停用')
    this.visible(id)
    this.db.prepare('UPDATE tenant SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run(status, now(), id)
    return this.get(id)
  }

  /** The first step of deleting: the tenant disappears at once, its data is removed in the background. */
  markDeleting(id: number) {
    if (id === DEFAULT_TENANT) throw bad('默认空间不能删除')
    if (this.visible(id).status !== 'DISABLED') throw conflict('请先停用租户，再删除')
    this.db.prepare("UPDATE tenant SET status = 'DELETING', version = version + 1, updated_at = ? WHERE id = ?").run(now(), id)
  }

  /** The limit on concurrent realtime queries of one tenant, if it has one of its own. */
  queryLimit(id: number): number | null {
    return (this.db.prepare('SELECT max_concurrent_queries AS n FROM tenant WHERE id = ?').get(id) as { n: number | null } | undefined)?.n ?? null
  }

  /**
   * Open paths are unique across tenants. A tenant's paths start with /open/{code}/; the default tenant keeps the
   * paths it had, but none of them may start with another tenant's code.
   */
  checkPath(tenantId: number, path: string) {
    const code = this.get(tenantId).code
    if (tenantId !== DEFAULT_TENANT) {
      if (!path.startsWith(`/open/${code}/`)) throw bad(`接口路径必须以 /open/${code}/ 开头`)
      return
    }
    const first = path.split('/')[2]
    if (this.db.prepare('SELECT 1 FROM tenant WHERE code = ? AND id != ?').get(first, DEFAULT_TENANT)) {
      throw bad(`/open/${first} 是其他租户的路径前缀，请换一个路径`)
    }
  }

  // ---- members ----

  members(tenantId: number): Member[] {
    return this.db.prepare(`${memberSummary} WHERE tenant_id = ? ORDER BY role, username`).all(tenantId) as unknown as Member[]
  }

  /** The accounts that can still be added to the tenant. Only their names: what else they can open is not its concern. */
  memberCandidates(tenantId: number): { username: string }[] {
    return this.db.prepare(`SELECT username FROM admin
      WHERE username NOT IN (SELECT username FROM tenant_member WHERE tenant_id = ?) ORDER BY username`).all(tenantId) as { username: string }[]
  }

  /** Adds an existing account, or newAccount created in the same step, all or nothing. */
  addMember(tenantId: number, input: JsonObject, newAccount?: NewAccount): Member {
    const username = text(input, 'username', '用户名', { max: 50 })
    const role = choice(input, 'role', '角色', ['ADMIN', 'MEMBER'] as const)
    return transaction(this.db, () => {
      if (newAccount) insertAccount(this.db, newAccount)
      return this.insertMember(tenantId, newAccount?.username ?? username, role)
    })
  }

  /** Runs inside the caller's transaction. */
  private insertMember(tenantId: number, username: string, role: TenantRole): Member {
    // Usernames are unique regardless of case; store the account's own spelling.
    const account = this.db.prepare('SELECT username FROM admin WHERE username = ? COLLATE NOCASE').get(username) as { username: string } | undefined
    if (!account) throw notFound('用户不存在，请选择已有账号或新建账号')
    if (this.db.prepare('SELECT 1 FROM tenant_member WHERE tenant_id = ? AND username = ?').get(tenantId, account.username)) throw conflict('该用户已是成员')
    this.db.prepare('INSERT INTO tenant_member (tenant_id, username, role, created_at) VALUES (?, ?, ?, ?)').run(tenantId, account.username, role, now())
    return this.member(tenantId, account.username)
  }

  private member(tenantId: number, username: string): Member {
    const member = this.db.prepare(`${memberSummary} WHERE tenant_id = ? AND username = ?`)
      .get(tenantId, username) as unknown as Member | undefined
    if (!member) throw notFound('成员不存在，请刷新列表')
    return member
  }

  updateMember(tenantId: number, username: string, input: JsonObject): Member {
    const role = choice(input, 'role', '角色', ['ADMIN', 'MEMBER'] as const)
    return transaction(this.db, () => {
      this.member(tenantId, username)
      this.db.prepare('UPDATE tenant_member SET role = ? WHERE tenant_id = ? AND username = ?').run(role, tenantId, username)
      this.keepAdministered(tenantId)
      return this.member(tenantId, username)
    })
  }

  removeMember(tenantId: number, username: string) {
    transaction(this.db, () => {
      this.member(tenantId, username)
      this.db.prepare('DELETE FROM tenant_member WHERE tenant_id = ? AND username = ?').run(tenantId, username)
      this.keepAdministered(tenantId)
    })
  }

  /** Runs inside the change's transaction: a tenant with members keeps at least one administrator among them. */
  private keepAdministered(tenantId: number) {
    if (unadministered(this.db, [tenantId]).length) throw conflict('租户至少需要一名管理员')
  }
}
