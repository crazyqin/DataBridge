import { transaction, type Db } from './db.ts'
import { bad, conflict, notFound } from './errors.ts'
import type { Json, JsonObject } from './json.ts'

const MAX_OWNERS = 50

/** Account names from a request, each once. */
function usernames(value: Json | undefined, label: string): string[] {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name.trim())) throw bad(`${label}必须是用户名数组`)
  const names = [...new Set((value as string[]).map(name => name.trim()))].sort()
  if (names.length > MAX_OWNERS) throw bad(`每个接口最多 ${MAX_OWNERS} 名负责人`)
  return names
}

/**
 * Who answers for an API: its creator, and whoever its owners or an administrator added. Tenant members change only the
 * APIs they own; tenant and platform administrators change all, also those without an owner. Ownership ends with the
 * account or its membership of the tenant (see migration 32).
 */
export class ApiOwners {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  of(apiId: number): string[] {
    return (this.db.prepare('SELECT username FROM api_owner WHERE api_id = ? ORDER BY username').all(apiId) as { username: string }[]).map(row => row.username)
  }

  /** Runs inside the caller's transaction. */
  add(apiId: number, username: string) {
    this.db.prepare('INSERT OR IGNORE INTO api_owner (api_id, username) VALUES (?, ?)').run(apiId, username)
  }

  /** The accounts that can be made owners: the tenant's members. */
  candidates(tenantId: number): { username: string; staffNo: string | null }[] {
    return this.db.prepare(`SELECT m.username, a.staff_no AS staffNo FROM tenant_member m JOIN admin a ON a.username = m.username
      WHERE m.tenant_id = ? ORDER BY m.username`).all(tenantId) as { username: string; staffNo: string | null }[]
  }

  private assertMembers(tenantId: number, names: string[], kept: string[]) {
    const members = new Set(this.candidates(tenantId).map(member => member.username))
    // A platform administrator owns what they created without being a member.
    const unknown = names.filter(name => !members.has(name) && !kept.includes(name))
    if (unknown.length) throw bad(`${unknown.join('、')} 不是当前租户的成员，请先在「成员」中添加`)
  }

  /**
   * Replaces an API's owners ({owners, expected}); expected are those the change was made from. Only an administrator
   * may leave it without any: nobody else could change it afterwards.
   */
  replace(tenantId: number, apiId: number, input: JsonObject, admin: boolean): { before: string[]; after: string[] } {
    const after = usernames(input.owners, '负责人'), expected = usernames(input.expected, '原负责人')
    if (!after.length && !admin) throw bad('请至少保留一名负责人')
    return transaction(this.db, () => {
      const before = this.of(apiId)
      if (before.length !== expected.length || before.some(name => !expected.includes(name))) throw conflict('负责人已被修改，请刷新后再操作')
      this.assertMembers(tenantId, after, before)
      this.db.prepare('DELETE FROM api_owner WHERE api_id = ?').run(apiId)
      for (const name of after) this.add(apiId, name)
      return { before, after }
    })
  }

  /** Adds owners to many APIs ({owners}), all or nothing; those they have stay. */
  addTo(tenantId: number, apiIds: number[], input: JsonObject): string[] {
    const names = usernames(input.owners, '负责人')
    if (!names.length) throw bad('请选择负责人')
    transaction(this.db, () => {
      this.assertMembers(tenantId, names, [])
      for (const id of apiIds) {
        if (!this.db.prepare('SELECT 1 FROM api WHERE id = ? AND tenant_id = ?').get(id, tenantId)) throw notFound('部分接口已不存在，请刷新后重新选择')
        for (const name of names) this.add(id, name)
        if (this.of(id).length > MAX_OWNERS) throw bad(`每个接口最多 ${MAX_OWNERS} 名负责人`)
      }
    })
    return names
  }
}
