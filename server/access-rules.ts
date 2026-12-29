import { now, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError, notFound } from './errors.ts'
import { integer, text } from './input.ts'
import type { JsonObject } from './json.ts'
import { validateRules, type AccessDecision, type AccessPolicy, type AccessRule, type AccessRules } from './access.ts'

/** An API that uses a rule set, as shown before a change and kept with each version. */
export interface RuleSetUser { id: number; name: string; mode: string; enabled: boolean }
/**
 * Allow and deny rules kept once for many APIs. An API that chooses a rule set refers to it: changing the set changes
 * who may call every API that uses it, at their next call.
 */
export interface AccessRuleSet {
  id: number; name: string; description: string; allow: AccessRule[]; deny: AccessRule[]; version: number
  createdAt: string; updatedAt: string; updatedBy: string | null
  /** The APIs whose staff authorization uses the set. */
  apis: RuleSetUser[]
  /** What a change of the set affects now (see impactOf); a change must name it, so that it is the one confirmed. */
  impact: string
}
/**
 * A version of a rule set as it was saved, kept for good and never changed: calls logged with the set's name and
 * version can be traced to the rules that decided them, also after the set changed or was deleted.
 * BASELINE: the version a set had when the upgrade to 2.6.0 began keeping versions; earlier ones were not kept.
 * DELETE records the deletion, with the rules the set had last.
 */
export interface RuleSetVersion {
  ruleSetId: number; version: number; action: 'CREATE' | 'UPDATE' | 'RESTORE' | 'DELETE' | 'BASELINE'
  name: string; description: string; allow: AccessRule[]; deny: AccessRule[]
  /** The APIs that used the set at the time (for BASELINE: when the upgrade ran). */
  apis: RuleSetUser[]
  restoredFrom: number | null; changedBy: string | null; changedAt: string
}
/**
 * Who changes a rule set. A set in use decides who may call the APIs that use it, so changing it takes the right to
 * change every one of them: their owner's, and for self-service SQL APIs an administrator's.
 */
export interface RuleSetActor { username: string; admin: boolean }

/** 409 codes the editor tells apart: it shows the affected APIs again, or reloads the set. */
export const IMPACT_CHANGED = 40911
export const VERSION_CHANGED = 40912

/** The affected APIs as one comparable value: which, in what mode, and whether they serve calls. */
const impactOf = (apis: RuleSetUser[]) => [...apis].sort((a, b) => a.id - b.id).map(api => `${api.id}:${api.mode}:${api.enabled ? 1 : 0}`).join(',')

interface Row {
  id: number; name: string; description: string; rules: string; version: number
  created_at: string; updated_at: string; updated_by: string | null
}
interface VersionRow {
  rule_set_id: number; version: number; action: RuleSetVersion['action']; name: string; description: string; rules: string; apis: string
  restored_from: number | null; changed_by: string | null; changed_at: string
}
const toVersion = (row: VersionRow): RuleSetVersion => {
  const rules = JSON.parse(row.rules) as AccessRules
  return { ruleSetId: row.rule_set_id, version: row.version, action: row.action, name: row.name, description: row.description,
    allow: rules.allow, deny: rules.deny, apis: JSON.parse(row.apis) as RuleSetUser[], restoredFrom: row.restored_from,
    changedBy: row.changed_by, changedAt: row.changed_at }
}

export class AccessRuleSets {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  private users(tenantId: number, id: number): RuleSetUser[] {
    return (this.db.prepare(`SELECT id, name, mode, enabled FROM api WHERE tenant_id = ? AND json_extract(access_policy, '$.ruleSetId') = ?
      ORDER BY name, id`).all(tenantId, id) as { id: number; name: string; mode: string; enabled: number }[])
      .map(api => ({ ...api, enabled: api.enabled === 1 }))
  }
  private view(tenantId: number, row: Row): AccessRuleSet {
    const rules = JSON.parse(row.rules) as AccessRules
    const apis = this.users(tenantId, row.id)
    return { id: row.id, name: row.name, description: row.description, allow: rules.allow, deny: rules.deny, version: row.version,
      createdAt: row.created_at, updatedAt: row.updated_at, updatedBy: row.updated_by, apis, impact: impactOf(apis) }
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
    if (!row) throw notFound('授权规则集不存在，可能已被删除，请刷新后重新选择')
    return this.view(tenantId, row)
  }

  /** Why the actor may not change a set these APIs use; null when they may. */
  refusal(apis: RuleSetUser[], actor: RuleSetActor): string | null {
    if (actor.admin) return null
    if (apis.some(api => api.mode === 'SQL')) return '该规则集用于自助 SQL 接口，决定谁能执行 SQL，只有租户管理员可以修改、恢复或删除'
    const owned = this.db.prepare('SELECT 1 FROM api_owner WHERE api_id = ? AND username = ?')
    const others = apis.filter(api => !owned.get(api.id, actor.username))
    if (!others.length) return null
    return `该规则集用于不由你负责的接口（${others.slice(0, 5).map(api => `「${api.name}」`).join('、')}${others.length > 5 ? ' 等' : ''}），决定谁能调用它们，只有租户管理员可以修改、恢复或删除`
  }
  private guard(apis: RuleSetUser[], actor: RuleSetActor) {
    const refusal = this.refusal(apis, actor)
    if (refusal) throw forbidden(refusal)
  }
  /**
   * A change of a set in use takes effect for its APIs at their next call, so it must come with the version and the
   * affected APIs that were confirmed; if either changed meanwhile, the change is refused for a new confirmation.
   */
  private checkCurrent(current: AccessRuleSet, input: JsonObject) {
    if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== current.version) {
      throw new HttpError(409, `规则集已被修改（当前为第 ${current.version} 版），请刷新后再编辑`, VERSION_CHANGED)
    }
    const confirmed = typeof input.impact === 'string' ? input.impact : ''
    if (confirmed !== current.impact) throw new HttpError(409, '使用该规则集的接口已变化，请重新确认影响范围', IMPACT_CHANGED)
  }
  /** Written in the transaction of the change it records. */
  private record(tenantId: number, set: AccessRuleSet, action: RuleSetVersion['action'], actor: RuleSetActor, restoredFrom: number | null = null) {
    const time = now()
    this.db.prepare(`INSERT INTO access_rule_set_version (tenant_id, rule_set_id, version, action, name, description, rules, apis,
      restored_from, changed_by, changed_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(tenantId, set.id, set.version, action,
      set.name, set.description, JSON.stringify({ allow: set.allow, deny: set.deny }), JSON.stringify(set.apis), restoredFrom, actor.username,
      action === 'DELETE' ? time : set.updatedAt, time)
  }

  save(tenantId: number, id: number | undefined, input: JsonObject, actor: RuleSetActor): AccessRuleSet {
    const name = text(input, 'name', '规则集名称', { max: 100, pattern: /^[^\x00-\x1f\x7f]+$/ })
    const description = text(input, 'description', '规则集说明', { max: 1000, optional: true })
    const rules = validateRules(input)
    // An empty set would let nobody in through every API that uses it; that is what switching authorization off is not.
    if (!rules.allow.length) throw bad('规则集至少需要一条允许规则')
    return transaction(this.db, () => {
      if (id !== undefined) {
        const current = this.get(tenantId, id)
        this.guard(current.apis, actor)
        this.checkCurrent(current, input)
      }
      if (this.db.prepare('SELECT 1 FROM access_rule_set WHERE tenant_id = ? AND name = ? AND id IS NOT ?').get(tenantId, name, id ?? null)) {
        throw conflict('规则集名称已存在')
      }
      const time = now()
      if (id === undefined) {
        const result = this.db.prepare(`INSERT INTO access_rule_set (tenant_id, name, description, rules, created_at, updated_at, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tenantId, name, description, JSON.stringify(rules), time, time, actor.username)
        const created = this.get(tenantId, Number(result.lastInsertRowid))
        this.record(tenantId, created, 'CREATE', actor)
        return created
      }
      this.db.prepare(`UPDATE access_rule_set SET name = ?, description = ?, rules = ?, version = version + 1, updated_at = ?, updated_by = ?
        WHERE id = ?`).run(name, description, JSON.stringify(rules), time, actor.username, id)
      const updated = this.get(tenantId, id)
      this.record(tenantId, updated, 'UPDATE', actor)
      return updated
    })
  }

  /**
   * Makes the rules of an earlier version current again, as a new version; the versions in between stay. The name and
   * description stay as they are now.
   */
  restore(tenantId: number, id: number, input: JsonObject, actor: RuleSetActor): AccessRuleSet {
    const from = integer(input, 'fromVersion', '要恢复的版本', 1, Number.MAX_SAFE_INTEGER)
    return transaction(this.db, () => {
      const current = this.get(tenantId, id)
      this.guard(current.apis, actor)
      this.checkCurrent(current, input)
      const source = this.version(tenantId, id, from)
      if (from === current.version) throw bad('这已经是当前版本')
      this.db.prepare('UPDATE access_rule_set SET rules = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(JSON.stringify({ allow: source.allow, deny: source.deny }), now(), actor.username, id)
      const restored = this.get(tenantId, id)
      this.record(tenantId, restored, 'RESTORE', actor, from)
      return restored
    })
  }

  /** A set still in use stays: its APIs would let nobody in, or fall back to rules nobody chose. Its versions stay too. */
  remove(tenantId: number, id: number, actor: RuleSetActor) {
    transaction(this.db, () => {
      const set = this.get(tenantId, id)
      this.guard(set.apis, actor)
      if (set.apis.length) {
        const names = set.apis.slice(0, 5).map(api => `「${api.name}」`).join('、')
        throw conflict(`规则集仍被 ${set.apis.length} 个接口使用（${names}${set.apis.length > 5 ? ' 等' : ''}），请先让它们改用其他规则`)
      }
      this.record(tenantId, set, 'DELETE', actor)
      this.db.prepare('DELETE FROM access_rule_set WHERE id = ?').run(id)
    })
  }

  // ---- versions ----

  /** Every rule set the tenant has had versions of, deleted ones included, newest change first. */
  history(tenantId: number) {
    return (this.db.prepare(`SELECT v.rule_set_id AS id, v.name, v.version, v.action, v.changed_by AS changedBy, v.changed_at AS changedAt,
        (SELECT count(*) FROM access_rule_set_version c WHERE c.rule_set_id = v.rule_set_id AND c.action != 'DELETE') AS versions,
        NOT EXISTS (SELECT 1 FROM access_rule_set s WHERE s.id = v.rule_set_id) AS deleted
      FROM access_rule_set_version v WHERE v.tenant_id = ? AND v.id = (SELECT max(id) FROM access_rule_set_version m WHERE m.rule_set_id = v.rule_set_id)
      ORDER BY v.id DESC`).all(tenantId) as { id: number; name: string; version: number; action: string; changedBy: string | null
      changedAt: string; versions: number; deleted: number }[]).map(item => ({ ...item, deleted: item.deleted === 1 }))
  }
  /** A set's versions, newest first, with its deletion if it was deleted. */
  versions(tenantId: number, id: number): RuleSetVersion[] {
    const rows = this.db.prepare('SELECT * FROM access_rule_set_version WHERE tenant_id = ? AND rule_set_id = ? ORDER BY id DESC')
      .all(tenantId, id) as unknown as VersionRow[]
    if (!rows.length) throw notFound('没有这个授权规则集的历史版本')
    return rows.map(toVersion)
  }
  /**
   * One version as it was saved. A version that was not kept (from before 2.6.0) is reported as missing; the set's
   * current rules never stand in for it.
   */
  version(tenantId: number, id: number, version: number): RuleSetVersion {
    const row = this.db.prepare(`SELECT * FROM access_rule_set_version WHERE tenant_id = ? AND rule_set_id = ? AND version = ? AND action != 'DELETE'`)
      .get(tenantId, id, version) as VersionRow | undefined
    if (!row) throw notFound(`授权规则集 #${id} 第 ${version} 版没有保存历史（早于 2.6.0 开始留存历史版本，或不属于当前租户），无法还原当时的规则`)
    return toVersion(row)
  }

  /**
   * The policy as it decides now: a policy that names a rule set takes the set's current rules before its own.
   * attribute completes a decision by that policy with the set and with whose rule it was, numbered as its owner shows
   * it. A set that is gone lets nobody in.
   */
  resolve(tenantId: number, policy: AccessPolicy): { policy: AccessPolicy; attribute: (decision: AccessDecision) => AccessDecision } {
    if (!policy.enabled || policy.ruleSetId == null) return { policy, attribute: decision => decision }
    const row = this.row(tenantId, policy.ruleSetId)
    if (!row) throw new HttpError(503, '接口使用的授权规则集已不存在，请在接口中重新选择')
    const rules = JSON.parse(row.rules) as AccessRules
    const ruleSet = { id: row.id, name: row.name, version: row.version }
    return {
      policy: { ...policy, allow: [...rules.allow, ...policy.allow], deny: [...rules.deny, ...policy.deny] },
      attribute: decision => {
        if (!decision.rule) return { ...decision, ruleSet }
        const [group, number] = decision.rule.split(':') as ['allow' | 'deny', string]
        const own = Number(number) - rules[group].length
        return own > 0 ? { ...decision, rule: `${group}:${own}`, ruleSource: 'API', ruleSet } : { ...decision, ruleSource: 'RULE_SET', ruleSet }
      },
    }
  }
}
