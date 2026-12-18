import { now, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError, notFound } from './errors.ts'
import { integer, text } from './input.ts'
import type { JsonObject } from './json.ts'
import { validateRules, type AccessPolicy, type AccessRule } from './access.ts'

/**
 * Allow and deny rules kept once for many APIs. An API that chooses a rule set refers to it: changing the set changes
 * who may call every API that uses it, at their next call.
 */
export interface AccessRuleSet {
  id: number; name: string; description: string; allow: AccessRule[]; deny: AccessRule[]; version: number
  createdAt: string; updatedAt: string; updatedBy: string | null
  /** The APIs whose staff authorization uses the set. */
  apis: { id: number; name: string; mode: string; enabled: boolean }[]
}
/** Who changes a rule set: one that self-service SQL APIs use decides who may run SQL, which is for administrators. */
export interface RuleSetActor { username: string; admin: boolean }

interface Row {
  id: number; name: string; description: string; rules: string; version: number
  created_at: string; updated_at: string; updated_by: string | null
}

export class AccessRuleSets {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  private users(tenantId: number, id: number) {
    return (this.db.prepare(`SELECT id, name, mode, enabled FROM api WHERE tenant_id = ? AND json_extract(access_policy, '$.ruleSetId') = ?
      ORDER BY name, id`).all(tenantId, id) as { id: number; name: string; mode: string; enabled: number }[])
      .map(api => ({ ...api, enabled: api.enabled === 1 }))
  }
  private view(tenantId: number, row: Row): AccessRuleSet {
    const rules = JSON.parse(row.rules) as { allow: AccessRule[]; deny: AccessRule[] }
    return { id: row.id, name: row.name, description: row.description, allow: rules.allow, deny: rules.deny, version: row.version,
      createdAt: row.created_at, updatedAt: row.updated_at, updatedBy: row.updated_by, apis: this.users(tenantId, row.id) }
  }
  private row(tenantId: number, id: number): Row | undefined {
    return this.db.prepare('SELECT * FROM access_rule_set WHERE id = ? AND tenant_id = ?').get(id, tenantId) as Row | undefined
  }

  list(tenantId: number): AccessRuleSet[] {
    return (this.db.prepare('SELECT * FROM access_rule_set WHERE tenant_id = ? ORDER BY name, id').all(tenantId) as unknown as Row[])
      .map(row => this.view(tenantId, row))
  }
  /** A rule set of the tenant; another tenant's is reported as missing. */
  get(tenantId: number, id: number): AccessRuleSet {
    const row = this.row(tenantId, id)
    if (!row) throw notFound('授权规则集不存在，请刷新后重新选择')
    return this.view(tenantId, row)
  }

  private guard(tenantId: number, id: number, actor: RuleSetActor) {
    if (!actor.admin && this.users(tenantId, id).some(api => api.mode === 'SQL')) {
      throw forbidden('该规则集用于自助 SQL 接口，决定谁能执行 SQL，只有租户管理员可以修改或删除')
    }
  }

  save(tenantId: number, id: number | undefined, input: JsonObject, actor: RuleSetActor): AccessRuleSet {
    const name = text(input, 'name', '规则集名称', { max: 100, pattern: /^[^\x00-\x1f\x7f]+$/ })
    const description = text(input, 'description', '规则集说明', { max: 1000, optional: true })
    const rules = validateRules(input)
    // An empty set would let nobody in through every API that uses it; that is what switching authorization off is not.
    if (!rules.allow.length) throw bad('规则集至少需要一条允许规则')
    return transaction(this.db, () => {
      if (id !== undefined) {
        if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== this.get(tenantId, id).version) {
          throw conflict('规则集已被修改，请刷新后再编辑')
        }
        this.guard(tenantId, id, actor)
      }
      if (this.db.prepare('SELECT 1 FROM access_rule_set WHERE tenant_id = ? AND name = ? AND id IS NOT ?').get(tenantId, name, id ?? null)) {
        throw conflict('规则集名称已存在')
      }
      const time = now()
      if (id === undefined) {
        const result = this.db.prepare(`INSERT INTO access_rule_set (tenant_id, name, description, rules, created_at, updated_at, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tenantId, name, description, JSON.stringify(rules), time, time, actor.username)
        return this.get(tenantId, Number(result.lastInsertRowid))
      }
      this.db.prepare(`UPDATE access_rule_set SET name = ?, description = ?, rules = ?, version = version + 1, updated_at = ?, updated_by = ?
        WHERE id = ?`).run(name, description, JSON.stringify(rules), time, actor.username, id)
      return this.get(tenantId, id)
    })
  }

  /** A set still in use stays: its APIs would let nobody in, or fall back to rules nobody chose. */
  remove(tenantId: number, id: number, actor: RuleSetActor) {
    transaction(this.db, () => {
      const set = this.get(tenantId, id)
      this.guard(tenantId, id, actor)
      if (set.apis.length) {
        const names = set.apis.slice(0, 5).map(api => `「${api.name}」`).join('、')
        throw conflict(`规则集仍被 ${set.apis.length} 个接口使用（${names}${set.apis.length > 5 ? ' 等' : ''}），请先让它们改用其他规则`)
      }
      this.db.prepare('DELETE FROM access_rule_set WHERE id = ?').run(id)
    })
  }

  /**
   * The policy as it decides now: a policy that names a rule set takes the set's current rules, and the set is
   * returned to be reported with the decision. A set that is gone lets nobody in.
   */
  resolve(tenantId: number, policy: AccessPolicy): { policy: AccessPolicy; ruleSet?: { id: number; name: string; version: number } } {
    if (!policy.enabled || policy.ruleSetId == null) return { policy }
    const row = this.row(tenantId, policy.ruleSetId)
    if (!row) throw new HttpError(503, '接口使用的授权规则集已不存在，请在接口中重新选择')
    const rules = JSON.parse(row.rules) as { allow: AccessRule[]; deny: AccessRule[] }
    return { policy: { ...policy, allow: rules.allow, deny: rules.deny }, ruleSet: { id: row.id, name: row.name, version: row.version } }
  }
}
