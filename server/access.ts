import { bad } from './errors.ts'
import { body, flag, integer, list, text } from './input.ts'
import type { Json, JsonObject } from './json.ts'

export interface DepartmentScope { path: (string | null)[]; descendants: boolean }
export interface AccessRule {
  staffNos: string[]; departments: DepartmentScope[]; employmentUnified: string[]; employmentLocal: string[]; posts: string[]
}
/**
 * An API's staff authorization. allow and deny are the API's own rules; ruleSetId names one of the tenant's shared rule
 * sets (see AccessRuleSets), whose rules, as they are when the call is made, count together with them: any allow rule of
 * either lets in, any deny rule of either refuses first.
 */
export interface AccessPolicy { enabled: boolean; staffBinding: string; allow: AccessRule[]; deny: AccessRule[]; ruleSetId?: number | null }
export interface AccessRules { allow: AccessRule[]; deny: AccessRule[] }
export interface StaffMember {
  staffNo: string; name: string; department: (string | null)[]; employmentUnified: string | null; employmentLocal: string | null; posts: string[]
  /** Every mapped column but the staff number, by parameter name (see staffFields); absent in records synced before 2.5.0. */
  fields?: Record<string, string | null>
}
export interface AccessDecision {
  allowed: boolean; reason: string; staffNo: string | null; rule: string | null; directoryVersion: number; policyVersion: number | null
  /** The shared rule set the policy uses, with the version of its rules then. */
  ruleSet?: { id: number; name: string; version: number }
  /**
   * With a rule set: whether rule is one of the set's or of the API's own, each numbered by itself. Absent when no rule
   * matched, and in older logs, from when a policy that used a set had no rules of its own.
   */
  ruleSource?: 'RULE_SET' | 'API'
}
export const disabledPolicy = (): AccessPolicy => ({ enabled: false, staffBinding: '', allow: [], deny: [] })

/**
 * Realtime SQL of an API with external identity verification can use the caller's staff directory record as
 * :_staff_<name> parameters, such as :_staff_post_1 or an extra field :_staff_post_area_id, so it needs no lookup of
 * its own. The record is found by the staff number the identity service returns (AccessPolicy.staffBinding, the
 * caller's staff number mapping), whether or not staff authorization is on.
 */
export const STAFF_PARAM_PREFIX = '_staff_'

/** The directory fields (names without the prefix) a statement uses; request parameters of the same name excepted. */
export function staffFieldsUsed(names: string[], params: { name: string }[]): string[] {
  return names.filter(name => name.startsWith(STAFF_PARAM_PREFIX) && !params.some(param => param.name === name))
    .map(name => name.slice(STAFF_PARAM_PREFIX.length))
}

function strings(input: JsonObject, key: string): string[] {
  const values = list(input, key, key)
  if (values.length > 1000) throw bad('每个授权条件最多选择 1000 项')
  return [...new Set(values.map(value => {
    if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\x00-\x1f]/.test(value)) throw bad('授权条件必须是非空文本')
    return value.trim()
  }))]
}

/** Allow and deny rules, of an API's own policy or of a shared rule set. */
export function validateRules(input: JsonObject): AccessRules {
  const rules = (key: string): AccessRule[] => {
    const values = list(input, key, key)
    if (values.length > 100) throw bad('允许和拒绝规则分别最多 100 组')
    return values.map(value => {
      const row = body(value)
      const departments = list(row, 'departments', '部门')
      if (departments.length > 1000) throw bad('每组最多选择 1000 个部门')
      const result: AccessRule = {
        staffNos: strings(row, 'staffNos'), employmentUnified: strings(row, 'employmentUnified'),
        employmentLocal: strings(row, 'employmentLocal'), posts: strings(row, 'posts'),
        departments: departments.map(value => {
          const scope = body(value), path = list(scope, 'path', '部门路径')
          if (!path.length || path.length > 4 || !path.at(-1) || path.some(p => p !== null && (typeof p !== 'string' || !p.trim() || p.length > 300))) throw bad('部门路径无效')
          return { path: path.map(p => typeof p === 'string' ? p.trim() : null), descendants: flag(scope, 'descendants', '包含下级', true) }
        }),
      }
      if (!Object.values(result).some(values => values.length)) throw bad('授权规则至少填写一个条件，空规则不能放行所有人')
      return result
    })
  }
  return { allow: rules('allow'), deny: rules('deny') }
}

/**
 * ruleSets: whether the policy may name a shared rule set, as an API's may; whether the rule set exists is for the
 * caller to check. A policy that is off names none, and then keeps no rules of its own either: switched on again, they
 * would decide without the set's deny rules.
 */
export function validatePolicy(value: Json | undefined, options: { ruleSets?: boolean } = {}): AccessPolicy {
  if (value === undefined) return disabledPolicy()
  const input = body(value)
  const enabled = flag(input, 'enabled', '人员授权', false)
  const staffBinding = text({ staffBinding: input.staffBinding || '' }, 'staffBinding', '工号映射', { max: 63, optional: true })
  const rules = validateRules(input)
  if (!options.ruleSets || input.ruleSetId == null) return { enabled, staffBinding, ...rules }
  const ruleSetId = integer(input, 'ruleSetId', '授权规则集', 1, Number.MAX_SAFE_INTEGER)
  return enabled ? { enabled, staffBinding, ...rules, ruleSetId } : { enabled, staffBinding, allow: [], deny: [] }
}

export function matchesRule(person: StaffMember, rule: AccessRule): boolean {
  const selected = (values: string[], actual: string | null) => !values.length || actual !== null && values.includes(actual)
  let depth = person.department.length
  while (depth && person.department[depth - 1] === null) depth--
  return selected(rule.staffNos, person.staffNo) && selected(rule.employmentUnified, person.employmentUnified)
    && selected(rule.employmentLocal, person.employmentLocal)
    && (!rule.posts.length || rule.posts.some(post => person.posts.includes(post)))
    && (!rule.departments.length || rule.departments.some(scope =>
      scope.path.every((part, i) => person.department[i] === part) && (scope.descendants || depth === scope.path.length)))
}
