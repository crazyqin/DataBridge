// What the editors decide about shared rule sets, kept free of browser-side imports so that tests can check it.

export interface Scope { path: (string | null)[]; descendants: boolean }
export interface Rule { staffNos: string[]; departments: Scope[]; employmentUnified: string[]; employmentLocal: string[]; posts: string[] }
export interface Rules { allow: Rule[]; deny: Rule[] }
export interface RuleSetUser { id: number; name: string; mode: string; enabled: boolean }

/**
 * What a preview sends: rules of the API's own (or of a set being edited) as drafted; a shared rule set the policy uses
 * is only named, so that the server decides by its rules as they are now, as a call would.
 */
export function previewPolicy(ruleSetId: number | null | undefined, draft: Rules) {
  return { enabled: true, staffBinding: '', allow: draft.allow, deny: draft.deny, ...(ruleSetId ? { ruleSetId } : {}) }
}

/** A set's rules as a copy of their own: editing it leaves the set, and the list it came from, unchanged. */
export function copyRules(set: Rules): Rules {
  return JSON.parse(JSON.stringify({ allow: set.allow, deny: set.deny })) as Rules
}

export const MODE_ORDER = ['REALTIME', 'SNAPSHOT', 'MANUAL', 'XINGCHEN', 'SQL'] as const

/** The APIs a change of a set affects, counted by mode in a fixed order; sql marks those that decide who runs SQL. */
export function impactSummary(apis: readonly RuleSetUser[]) {
  return {
    total: apis.length,
    enabled: apis.filter(api => api.enabled).length,
    byMode: MODE_ORDER.map(mode => ({ mode, count: apis.filter(api => api.mode === mode).length })),
    sql: apis.filter(api => api.mode === 'SQL'),
  }
}

export const scopeLabel = (scope: Scope) => scope.path.filter(Boolean).join(' / ') + (scope.descendants ? '（含下级）' : '（仅本部门）')

/** The conditions of a rule by kind, with each selected value as shown. */
export const RULE_FIELDS = [
  { key: 'staffNos', label: '人员' }, { key: 'departments', label: '部门' }, { key: 'employmentUnified', label: '用工方式（统一）' },
  { key: 'employmentLocal', label: '用工方式（本地）' }, { key: 'posts', label: '岗位' },
] as const
type FieldKey = (typeof RULE_FIELDS)[number]['key']
const values = (rule: Rule, key: FieldKey): string[] => key === 'departments' ? rule.departments.map(scopeLabel) : rule[key]

/** One rule in a line, such as 部门 甲公司 / 运营部（含下级） · 岗位 营业员. person: how a staff number is shown. */
export function describeRule(rule: Rule, person: (staffNo: string) => string = staffNo => staffNo): string {
  const shown = (key: FieldKey) => key === 'staffNos' ? rule.staffNos.map(person) : values(rule, key)
  return RULE_FIELDS.filter(field => values(rule, field.key).length).map(field => `${field.label} ${shown(field.key).join('、')}`).join(' · ')
}

export interface FieldChange { key: FieldKey; label: string; added: string[]; removed: string[]; kept: string[] }
export interface RuleChange {
  status: 'same' | 'added' | 'removed' | 'changed'
  /** Positions (1-based) in the older and the newer version, as decisions name them (allow:2). */
  before: number | null; after: number | null
  fields: FieldChange[]
}

function compare(before: Rule | null, after: Rule | null): FieldChange[] {
  return RULE_FIELDS.map(field => {
    const old = before ? values(before, field.key) : [], next = after ? values(after, field.key) : []
    return { key: field.key, label: field.label, added: next.filter(value => !old.includes(value)),
      removed: old.filter(value => !next.includes(value)), kept: next.filter(value => old.includes(value)) }
  }).filter(change => change.added.length || change.removed.length || change.kept.length)
}

/**
 * How one group of rules (allow or deny) changed between two versions. Rules that stayed as they were are matched
 * first wherever they moved; each other rule is paired with the remaining older rule it shares most conditions with
 * (a changed rule); a rule sharing none was added, and older rules left over were removed.
 */
export function diffGroup(before: readonly Rule[], after: readonly Rule[]): RuleChange[] {
  const key = (rule: Rule) => JSON.stringify(RULE_FIELDS.map(field => [...values(rule, field.key)].sort()))
  const shared = (a: Rule, b: Rule) => RULE_FIELDS.reduce((sum, field) => sum + values(a, field.key).filter(value => values(b, field.key).includes(value)).length, 0)
  const unmatched = new Set(before.map((_, i) => i))
  const pairs = after.map(rule => {
    const match = [...unmatched].find(i => key(before[i]) === key(rule))
    if (match !== undefined) unmatched.delete(match)
    return match
  })
  const changes = after.map((rule, i): RuleChange => {
    const same = pairs[i]
    if (same !== undefined) return { status: 'same', before: same + 1, after: i + 1, fields: compare(before[same], rule) }
    let best: number | undefined, score = 0
    for (const j of unmatched) {
      const overlap = shared(before[j], rule)
      if (overlap > score) { best = j; score = overlap }
    }
    if (best === undefined) return { status: 'added', before: null, after: i + 1, fields: compare(null, rule) }
    unmatched.delete(best)
    return { status: 'changed', before: best + 1, after: i + 1, fields: compare(before[best], rule) }
  })
  return [...changes, ...[...unmatched].map((i): RuleChange => ({ status: 'removed', before: i + 1, after: null, fields: compare(before[i], null) }))]
}

export function diffRules(before: Rules, after: Rules) {
  const allow = diffGroup(before.allow, after.allow), deny = diffGroup(before.deny, after.deny)
  return { allow, deny, changed: [...allow, ...deny].some(change => change.status !== 'same') }
}

/** Conditions of rules the current directory no longer has, as the server reports them, in lines for a warning. */
export function missingLines(missing: { staffNos: string[]; departments: (string | null)[][]; employmentUnified: string[]; employmentLocal: string[]; posts: string[] }) {
  return [
    missing.staffNos.length && `人员（工号）：${missing.staffNos.join('、')}`,
    missing.departments.length && `部门：${missing.departments.map(path => path.filter(Boolean).join(' / ')).join('、')}`,
    missing.employmentUnified.length && `用工方式（统一）：${missing.employmentUnified.join('、')}`,
    missing.employmentLocal.length && `用工方式（本地）：${missing.employmentLocal.join('、')}`,
    missing.posts.length && `岗位：${missing.posts.join('、')}`,
  ].filter((line): line is string => !!line)
}
