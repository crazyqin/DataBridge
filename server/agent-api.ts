import { AUTH_PARAM_PREFIX } from './external-auth.ts'
import { STAFF_PARAM_PREFIX, validatePolicy } from './access.ts'
import type { AgentVerifier } from './agent-settings.ts'
import type { Api, Mode } from './apis.ts'
import type { Db } from './db.ts'
import type { Directory } from './directory.ts'
import { bad, conflict, forbidden, HttpError } from './errors.ts'
import { body } from './input.ts'
import { isObject, stringify, type Json, type JsonObject } from './json.ts'
import { parseSql } from './sql.ts'
import type { Field } from './values.ts'

// What agents see of APIs and what they may write (/agent/v1). The pages show and accept more: an agent works from
// text it was given, so it gets no secrets, and what decides who may call an existing API stays with people.

/** Self-service SQL opens a whole database account, and a Xingchen API holds an application key: both are read-only here. */
export const AGENT_MODES: readonly Mode[] = ['REALTIME', 'SNAPSHOT', 'MANUAL']

/** Who may call an API: an agent sets it for a new API only. */
const ACCESS_FIELDS = ['auth', 'authConnectionId', 'accessPolicy', 'userAgents']
const EDITABLE_FIELDS = ['name', 'code', 'path', 'method', 'datasourceId', 'sql', 'params', 'fields', 'filters', 'keyFields', 'cron', 'cronTimezone',
  'allowEmpty', 'timeoutSeconds', 'maxRows', 'coalesce', 'projectIds']
const CREATE_FIELDS = ['mode', ...EDITABLE_FIELDS, ...ACCESS_FIELDS]

/**
 * The API without its verifier, Xingchen application or anything else that is secret; syncError as the caller may see
 * it. allowed: whether the agent's owner may change the API (see ApiOwners).
 */
export function agentView(api: Api, syncError: string | null, allowed: boolean) {
  return {
    id: api.id, version: api.version, enabled: api.enabled, editable: allowed && AGENT_MODES.includes(api.mode), owners: api.owners,
    name: api.name, code: api.code, path: api.path, method: api.method, mode: api.mode,
    auth: api.auth, authConnectionId: api.authConnectionId, authConnectionName: api.authConnectionName, accessPolicy: api.accessPolicy, userAgents: api.userAgents,
    datasourceId: api.datasourceId, sql: api.sql, params: api.params, fields: api.fields, filters: api.filters, keyFields: api.keyFields,
    cron: api.cron, cronTimezone: api.cronTimezone, allowEmpty: api.allowEmpty, timeoutSeconds: api.timeoutSeconds, maxRows: api.maxRows,
    coalesce: api.coalesce, projectIds: api.projectIds,
    sync: api.mode === 'SNAPSHOT' ? { at: api.syncAt, status: api.syncStatus, count: api.syncCount, error: syncError, nextAt: api.nextSyncAt ?? null } : null,
    createdAt: api.createdAt, updatedAt: api.updatedAt,
  }
}

export const agentSummary = ({ id, version, enabled, owners, name, code, path, method, mode, auth, projectIds, syncStatus, updatedAt }: Api, allowed: boolean) =>
  ({ id, version, enabled, editable: allowed && AGENT_MODES.includes(mode), owners, name, code, path, method, mode, auth, projectIds, syncStatus, updatedAt })

/** Misspelt or made-up fields are refused: ignoring them would look as if they had taken effect. */
export function known(input: JsonObject, fields: string[], where = '') {
  const unknown = Object.keys(input).filter(key => !fields.includes(key))
  if (unknown.length) throw bad(`${where}不支持的字段：${unknown.join('、')}。可用字段：${fields.join('、')}`)
}

export function assertEditable(api: Api) {
  if (!AGENT_MODES.includes(api.mode)) throw forbidden('自助 SQL 和星辰转发接口只能在页面修改')
}

/**
 * Request parameters as agents write them: always text, which the SQL converts (:start_date::date), so that there is
 * no type to choose. Those the API already has keep the type they were given on the pages.
 */
function textParams(params: Json, current: Field[]): Json {
  if (!Array.isArray(params)) throw bad('params 必须是数组，如 [{"name": "start_date", "required": true}]')
  return params.map(param => {
    known(body(param), ['name', 'type', 'required'], 'params 中')
    const { name, type, required } = param as JsonObject
    const kept = current.find(item => item.name === name)?.type ?? 'string'
    if (type != null && type !== 'string' && type !== kept) {
      throw bad(`请求参数只支持 string：请去掉参数 ${String(name)} 的 type，在 SQL 中转换，如 :start_date::date、:amount::numeric`)
    }
    return { name, type: type ?? kept, required: required ?? false }
  })
}

/** Column definitions: a field that is not known would otherwise be dropped without a word. */
function columns(fields: Json) {
  if (Array.isArray(fields)) for (const field of fields) if (isObject(field)) known(field, ['name', 'type', 'required'], 'fields 中')
}

/** Who may call a new API. A condition that is not known would be dropped, and the rule would then match more people. */
function policyInput(policy: JsonObject) {
  known(policy, ['enabled', 'staffBinding', 'ruleSetId', 'allow', 'deny'], 'accessPolicy 中')
  const rules = ['allow', 'deny'].flatMap(key => Array.isArray(policy[key]) ? policy[key] : [])
  for (const rule of rules) {
    known(body(rule), ['staffNos', 'departments', 'employmentUnified', 'employmentLocal', 'posts'], '授权规则中')
    const { departments } = rule as JsonObject
    if (Array.isArray(departments)) for (const department of departments) known(body(department), ['path', 'descendants'], '部门条件中')
  }
  if (!policy.enabled && (rules.length || policy.ruleSetId != null)) throw bad('accessPolicy.enabled 为 false 时规则不生效，任何持有效令牌的员工都能调用；要使用规则请改为 true')
}

/** A new API's configuration from an agent; always disabled. verifier: the identity service agents themselves come through. */
export function agentCreateInput(input: JsonObject, verifier: AgentVerifier): JsonObject {
  if (Object.hasOwn(input, 'enabled')) throw bad('新建的接口一律先停用，不能指定 enabled')
  known(input, CREATE_FIELDS)
  if (typeof input.mode !== 'string' || !AGENT_MODES.includes(input.mode as Mode)) {
    throw bad(`mode 必须是 ${AGENT_MODES.join(' / ')} 之一；自助 SQL 和星辰转发请在页面创建`)
  }
  const auth = input.auth ?? 'EXTERNAL'
  if (auth === 'PUBLIC') throw bad('公开接口任何人都能调用，只能在页面创建；请使用 EXTERNAL 或 API_KEY')
  if (input.params != null) input = { ...input, params: textParams(input.params, []) }
  columns(input.fields)
  if (auth !== 'EXTERNAL') return { ...input, auth, enabled: false }
  if (!isObject(input.accessPolicy) || typeof input.accessPolicy.enabled !== 'boolean') {
    throw bad('请用 accessPolicy 写明谁能调用：{"enabled": false} 表示任何持有效令牌的员工都能调用；'
      + '{"enabled": true, "ruleSetId": …} 或 {"enabled": true, "allow": […]} 表示只有规则允许的人员能调用，两者可以同时使用')
  }
  policyInput(input.accessPolicy)
  const authConnectionId = input.authConnectionId ?? verifier.connectionId
  const staffBinding = input.accessPolicy.staffBinding ?? (authConnectionId === verifier.connectionId ? verifier.binding.name : '')
  return { ...input, auth, authConnectionId, accessPolicy: { ...input.accessPolicy, staffBinding }, enabled: false }
}

/** An existing API's configuration with an agent's changes ({version, changes}); only the fields to change are given. */
export function agentUpdateInput(current: Api, input: JsonObject): JsonObject {
  known(input, ['version', 'changes'])
  const changes = body(input.changes ?? null)
  assertEditable(current)
  const fixed = Object.keys(changes).filter(key => ACCESS_FIELDS.includes(key))
  if (fixed.length) throw bad(`访问方式和人员授权只能在页面修改：${fixed.join('、')}`)
  if (Object.hasOwn(changes, 'mode')) throw bad('不能修改数据模式：已存储的数据会被清空，请在页面操作或新建接口')
  if (Object.hasOwn(changes, 'enabled')) throw bad('启用和停用不是配置修改，请使用单独的操作')
  known(changes, EDITABLE_FIELDS)
  if (!Object.keys(changes).length) throw bad('changes 中没有要修改的字段')
  columns(changes.fields)
  // Untouched projects are left alone rather than assigned again.
  const { projectIds: _projectIds, ...rest } = current
  return { ...rest as unknown as JsonObject, ...changes, ...(Object.hasOwn(changes, 'params') ? { params: textParams(changes.params, current.params) } : {}),
    version: input.version ?? null }
}

/**
 * An API's configuration with an earlier version's put back. Whether it is enabled and its projects stay as they are.
 * What an agent may not change it may not bring back either: who may call the API, and the mode.
 */
export function agentRestoreInput(current: Api, config: JsonObject): JsonObject {
  if (config.mode !== current.mode) throw forbidden('该版本的数据模式与现在不同，恢复会清空已存储的数据，请在页面操作')
  const access = (api: JsonObject) => stringify([api.auth, api.authConnectionId ?? null, validatePolicy(api.accessPolicy, { ruleSets: true }) as unknown as Json, api.userAgents ?? []])
  if (access(config) !== access(current as unknown as JsonObject)) throw forbidden('该版本的访问方式或人员授权与现在不同，这些只能在页面修改；可以只把需要的字段改回去')
  const { projectIds: _projectIds, ...rest } = current
  const now = rest as unknown as JsonObject
  const earlier = EDITABLE_FIELDS.filter(field => Object.hasOwn(config, field) && stringify(config[field]) !== stringify(now[field] ?? null))
  if (!earlier.length) throw bad('该版本与当前配置相同，不需要恢复')
  return { ...now, ...Object.fromEntries(earlier.map(field => [field, config[field]])) }
}

/** What stopping, moving or deleting an API affects; calls as far back as the log goes, 30 days at most. */
export interface ApiImpact { enabled: boolean; days: number; calls: number; lastCallAt: string | null; keys: number; storedRows: number }

export function impactOf(db: Db, api: Api, logDays: number): ApiImpact {
  const days = Math.min(30, logDays), since = new Date(Date.now() - days * 86_400_000).toISOString()
  // The editor's tests are not calls; before 2.1.3 a deleted API's ID could be given to a new one.
  const { calls, last } = db.prepare(`SELECT count(*) AS calls, max(at) AS last FROM request_log
    WHERE tenant_id = ? AND at >= max(?, ?) AND api_id = ? AND test_by IS NULL`).get(api.tenantId, since, api.createdAt, api.id) as { calls: number; last: string | null }
  const count = (sql: string) => (db.prepare(sql).get(api.id) as { n: number }).n
  return { enabled: api.enabled, days, calls, lastCallAt: last, keys: count('SELECT count(*) AS n FROM api_key_access WHERE api_id = ?'),
    storedRows: api.mode === 'MANUAL' ? count('SELECT count(*) AS n FROM api_row WHERE api_id = ?') : api.syncCount ?? 0 }
}

const CONFIRM_NEEDED = 40913
/** A change that callers will notice, not made yet: what it affects, and the text that repeats the request with consent. */
export class ConfirmError extends HttpError {
  readonly confirm: string
  readonly impact: ApiImpact
  constructor(action: string, confirm: string, impact: ApiImpact) {
    super(409, `${action}需要确认：请把影响告诉用户，得到同意后带上 confirm=${confirm} 重新提交`, CONFIRM_NEEDED)
    this.confirm = confirm
    this.impact = impact
  }
}

/** Only an API nobody can call any more is deleted, and rows entered by hand only by the people who entered them. */
export function assertDeletable(api: Api, impact: ApiImpact) {
  if (api.enabled) throw conflict('请先停用接口，确认没有调用方受影响后再删除')
  if (api.mode === 'MANUAL' && impact.storedRows) throw forbidden(`接口中有 ${impact.storedRows} 行手工维护的数据，删除后无法恢复，请在页面操作`)
}

export interface FieldChange { field: string; before: Json; after: Json }

/** Field by field, what a save changes; for a new API everything that is set. */
export function changesOf(before: Api | undefined, after: Api): FieldChange[] {
  const old = before as unknown as JsonObject | undefined, next = after as unknown as JsonObject
  const empty = (value: Json) => value === null || value === '' || Array.isArray(value) && !value.length
  return CREATE_FIELDS.flatMap(field => {
    const value = next[field] ?? null, previous = old?.[field] ?? null
    return (old ? stringify(previous) === stringify(value) : empty(value)) ? [] : [{ field, before: previous, after: value }]
  })
}

/** Whether callers have to use another address. */
export const moved = (before: Api, after: Api) => before.path !== after.path || before.method !== after.method

/** What the agent should tell its owner before the change is made; given: the fields it sent. */
export function warningsOf(before: Api | undefined, after: Api, given: JsonObject): string[] {
  const warnings: string[] = []
  const blank = (value: Json | undefined) => value == null || value === '' || value === false || Array.isArray(value) && !value.length
  const unused = EDITABLE_FIELDS.filter(field => !blank(given[field]) && blank((after as unknown as JsonObject)[field]))
  if (unused.length) warnings.push(`${after.mode} 模式不使用这些字段，已忽略：${unused.join('、')}。`)
  const personal = after.mode === 'REALTIME'
    && parseSql(after.sql!).names.some(name => name.startsWith(AUTH_PARAM_PREFIX) || name.startsWith(STAFF_PARAM_PREFIX))
  if (after.auth === 'PUBLIC') warnings.push('这是公开接口：任何人不需要凭证就能读取全部结果。')
  if (after.auth === 'EXTERNAL' && !after.accessPolicy.enabled && !personal) {
    warnings.push(after.mode === 'REALTIME'
      ? '没有开启人员授权，SQL 也没有使用身份参数：任何持有效令牌的员工都能读到全部结果。'
      : '没有开启人员授权：任何持有效令牌的员工都能读到全部数据。')
  }
  if (after.auth === 'EXTERNAL' && after.accessPolicy.enabled && after.accessPolicy.ruleSetId == null && !after.accessPolicy.allow.length) {
    warnings.push('开启了人员授权但没有允许规则：目前没有人能调用。')
  }
  if (!before && after.auth === 'API_KEY') warnings.push('创建后还需要租户管理员在「调用密钥」中授权，调用方才能使用。')
  if (before?.enabled) {
    warnings.push('接口正在启用中，保存后立即对调用方生效。')
    if (moved(before, after)) warnings.push(`调用地址将从 ${before.method} ${before.path} 变为 ${after.method} ${after.path}，原地址立即失效。`)
    const accepts = (api: Api) => api.mode === 'REALTIME' ? api.params.map(param => param.name) : api.filters
    const dropped = accepts(before).filter(name => !accepts(after).includes(name))
    if (dropped.length) warnings.push(`不再接受参数 ${dropped.join('、')}：仍然传入的调用会失败。`)
    const required = after.params.filter(param => param.required && !before.params.some(old => old.name === param.name && old.required)).map(param => param.name)
    if (required.length) warnings.push(`参数 ${required.join('、')} 变为必填：没有传入的调用会失败。`)
  }
  return warnings
}

/** The people and departments a new API's own rules name that the staff directory does not have; a rule set's are not its to correct. */
export function unmatchedWarnings(directory: Directory, api: Api): string[] {
  const { enabled, ruleSetId, allow, deny } = api.accessPolicy
  if (!enabled || ruleSetId != null && !allow.length && !deny.length) return []
  const { directoryVersion, staffNos, departments, employmentUnified, employmentLocal, posts } = directory.missing(api.tenantId, api.accessPolicy)
  if (!directoryVersion) return ['人员目录还没有同步：同步成功前不能启用这个接口。']
  const missing = [['工号', staffNos], ['部门', departments.map(path => path.map(part => part ?? '（空）').join('/'))], ['用工方式（统一）', employmentUnified], ['用工方式（本地）', employmentLocal],
    ['岗位', posts]] as const
  const named = missing.filter(([, values]) => values.length).map(([label, values]) => `${label} ${values.join('、')}`)
  return named.length ? [`人员目录中没有：${named.join('；')}。这些条件目前不会匹配任何人，请核对。`] : []
}

/** What rules can name, narrowed to what contains the search text; departments near the root first. */
export function directoryOptions(directory: Directory, tenantId: number, search: string) {
  const LIMIT = 100, found = directory.options(tenantId)
  const matching = <T>(values: T[], text: (value: T) => string) => values.filter(value => text(value).toLowerCase().includes(search.toLowerCase()))
  const departments = matching(found.departments, path => path.map(part => part ?? '').join('/')).sort((a, b) => a.length - b.length)
  const lists = { departments, employmentUnified: matching(found.employmentUnified, String), employmentLocal: matching(found.employmentLocal, String), posts: matching(found.posts, String) }
  return { ...Object.fromEntries(Object.entries(lists).map(([key, values]) => [key, values.slice(0, LIMIT)])),
    more: Object.entries(lists).filter(([, values]) => values.length > LIMIT).map(([key]) => key) }
}
