import { ElMessage, ElMessageBox } from 'element-plus'
import { reactive } from 'vue'
import { createRequestTrace, type RequestTrace } from './request-trace'

export type TenantRole = 'ADMIN' | 'MEMBER'
export interface TenantRef { id: number; code: string; name: string; status: 'ACTIVE' | 'DISABLED'; role: TenantRole }
export interface Account { username: string; platformAdmin: boolean; tenants: TenantRef[] }
/** The tenant whose API paths need no /open/{code}/ prefix. */
export const DEFAULT_TENANT = 1

/** The signed-in account and the tenant the pages work in; every /admin request names that tenant. */
export const session = reactive<{ account?: Account; tenant?: TenantRef }>({})
/** The part of a new API path the tenant fixes. */
export const pathPrefix = () => session.tenant && session.tenant.id !== DEFAULT_TENANT ? `/open/${session.tenant.code}/` : '/open/'
export interface DepartmentScope { path: (string | null)[]; descendants: boolean }
export interface AccessRule { staffNos: string[]; departments: DepartmentScope[]; employmentUnified: string[]; employmentLocal: string[]; posts: string[] }
export interface AccessRules { allow: AccessRule[]; deny: AccessRule[] }
/** ruleSetId: the shared rule set whose rules count together with the policy's own allow and deny. */
export interface AccessPolicy extends AccessRules { enabled: boolean; staffBinding: string; ruleSetId?: number | null }
export interface RuleSetUser { id: number; name: string; mode: Mode; enabled: boolean }
export interface AccessRuleSet extends AccessRules {
  id: number; name: string; description: string; version: number; createdAt: string; updatedAt: string; updatedBy: string | null
  apis: RuleSetUser[]
  /** The affected APIs as the server compares them: a change of a set in use sends back the one confirmed. */
  impact: string
  /** Why the user may not change it; null when they may. */
  locked: string | null
}
/** A kept version of a rule set; BASELINE is the version a set had when 2.6.0 began keeping them. */
export interface RuleSetVersion extends AccessRules {
  ruleSetId: number; version: number; action: 'CREATE' | 'UPDATE' | 'RESTORE' | 'DELETE' | 'BASELINE'
  name: string; description: string; apis: RuleSetUser[]; restoredFrom: number | null; changedBy: string | null; changedAt: string
}
export const RULE_SET_ACTIONS: Record<RuleSetVersion['action'], string> = { CREATE: '新建', UPDATE: '修改', RESTORE: '恢复', DELETE: '删除', BASELINE: '升级时留存' }
/** 409 codes of rule set changes: the affected APIs, or the set itself, changed after they were shown. */
export const IMPACT_CHANGED = 40911
export const VERSION_CHANGED = 40912
export interface AccessDecision {
  allowed: boolean; reason: string; staffNo: string | null; rule: string | null; directoryVersion: number; policyVersion: number | null
  ruleSet?: { id: number; name: string; version: number }
  /** With a rule set: whose rule decided; absent when none matched, and in older logs, where it was the set's. */
  ruleSource?: 'RULE_SET' | 'API'
}
/** The rule that decided, with the shared rule set it belongs to; for a policy that uses a set, its own rules are named so. */
export const decidingRule = (decision: AccessDecision) =>
  [decision.ruleSource === 'API' ? '接口自定义规则' : decision.ruleSet && `规则集「${decision.ruleSet.name}」v${decision.ruleSet.version}`, decision.rule]
    .filter(Boolean).join(' · ') || '—'
export interface StaffMember {
  staffNo: string; name: string; department: (string | null)[]; employmentUnified: string | null; employmentLocal: string | null; posts: string[]
  /** Every mapped column by parameter name (realtime SQL uses them as :_staff_<name>); absent before the first sync of 2.5.0. */
  fields?: Record<string, string | null>
}
export interface DirectoryConfig {
  datasourceId: number; sql: string; cron: string; timezone: string; scheduled: boolean; timeoutSeconds: number; maxRows: number; changeThreshold: number
  mapping: { staffNo: string; name: string; departments: string[]; employmentUnified: string; employmentLocal: string; posts: string[]; extras?: { name: string; column: string; label?: string }[] }
}
/** The directory the tenant's access is decided by, and the :_staff_ parameters its records give realtime SQL. */
export interface DirectoryParameters {
  directory: { source: 'OWN' | 'SHARED'; name: string | null; configured: boolean; snapshotVersion: number; syncedAt: string | null; count: number }
  parameters: { name: string; label: string; column: string | null }[]
}
/** Realtime SQL refers to fields of the caller's directory record as :_staff_<name>. */
export const STAFF_PARAM_PREFIX = '_staff_'
/** Parameter names of the fixed fields; the rest of a record's fields are extras. */
export const FIXED_STAFF_FIELD = /^(no|name|employment_unified|employment_local|department_\d+|post_\d+)$/
export const defaultAccessPolicy = (enabled = true): AccessPolicy => ({ enabled, staffBinding: '', allow: [], deny: [] })
export const STUDIO_ACTION_LABELS = { feedback: '提交反馈', status: '查询状态', withdraw: '撤回反馈', 'skill-check': '检查 Skill', 'skill-download': '下载 Skill' }

export type FieldType = 'string' | 'integer' | 'decimal' | 'boolean' | 'date' | 'datetime'
export interface Field { name: string; type: FieldType; required: boolean }
export type Mode = 'REALTIME' | 'SNAPSHOT' | 'MANUAL' | 'XINGCHEN' | 'SQL'
export interface LogWindow { from: string; to: string }
export interface LogStats extends LogWindow { total: number; failed: number }
export type AuthHeaderValue =
  | { type: 'literal'; value: string }
  | { type: 'timestamp'; unit: 'milliseconds' | 'seconds' }
  | { type: 'digest'; algorithm: 'md5' | 'sha256' | 'sha512'; encoding: 'hex' | 'base64'; parts: AuthHeaderValue[] }
export interface ExternalAuthConfig {
  url: string; method: 'GET' | 'POST'; inputHeader: string; inputPrefix: string
  tokenLocation: 'header' | 'query' | 'json' | 'form'; tokenName: string; tokenPrefix: string
  headers: Record<string, string>; dynamicHeaders: Record<string, AuthHeaderValue>; body: Record<string, unknown>
  successStatus: number; successPath: string; successValue: unknown; timeoutSeconds: number
  successConditions: { path: string; value: unknown }[]
  bindings: { name: string; path: string; type: FieldType }[]
}
export const defaultExternalAuth = (): ExternalAuthConfig => ({
  url: '', method: 'POST', inputHeader: 'Authorization', inputPrefix: 'Bearer ',
  tokenLocation: 'header', tokenName: 'Authorization', tokenPrefix: 'Bearer ', headers: {}, dynamicHeaders: {}, body: {},
  successStatus: 200, successPath: 'active', successValue: true, successConditions: [], timeoutSeconds: 5, bindings: [],
})

export interface ExternalAuthTrace {
  redacted?: boolean
  credentialsMasked?: boolean
  /** The reader may see the outcome only; request, response and checks are withheld (not missing). */
  detailsHidden?: boolean
  at: string; elapsedMs: number; ok: boolean; error: string | null; detail: string | null
  request: { method: string; url: string; headers: Record<string, string>; body: string | null; truncated: boolean } | null
  response: { status: number; statusText: string; headers: Record<string, string>; body: string | null; truncated: boolean } | null
  checks: { path: string; expected: unknown; actual: unknown; exists: boolean; matched: boolean }[]
}

export type CallStage = 'request' | 'routing' | 'access' | 'identity' | 'authorization' | 'query' | 'forward' | 'response' | 'stream'
export interface CallRequestTrace {
  authorization?: AccessDecision
  method: string; path: string; status: number; responseType: string | null
  headers: string; headersTruncated: boolean; query: string; queryTruncated: boolean
  body: string | null; bodyTruncated: boolean; bodyNote: string | null
  url?: string; urlTruncated?: boolean; clientAddress?: string
  api?: Pick<Api, 'id' | 'name' | 'code' | 'path' | 'method' | 'mode' | 'auth' | 'version' | 'datasourceId' |
    'authConnectionId' | 'authConnectionName' | 'xingchenConnectionId' | 'xingchenConnectionName' | 'timeoutSeconds' | 'maxRows' | 'syncAt'> | null
  parameters?: string; parametersTruncated?: boolean; pagination?: { page: number; pageSize: number } | null
  steps?: { stage: CallStage; elapsedMs: number; ok: boolean }[]; errorStage?: CallStage | null
  statusText?: string; responseHeaders?: string; responseHeadersTruncated?: boolean
  responseBody?: string | null; responseBodyTruncated?: boolean; responseBodyNote?: string | null; responseBytes?: number
  stream?: { bytes: number; events: number; lastEvent: string | null }
  queryTiming?: { slots: { active: number; limit: number } | null; acquireMs: number; newConnection: boolean
    pool: { total: number; idle: number; waiting: number; max: number } | null; executeMs: number; readMs: number; convertMs: number
    serializeMs: number; joined: string | null }
  sql?: { text: string | null; maxRows: number | null; staffNo: string | null; datasourceId: number | null; queuedMs: number | null
    executionMs: number | null; columns: string[] | null; truncated: boolean | null; sqlstate: string | null
    truncatedBy?: 'rows' | 'bytes' | null; bytes?: number | null; message?: string | null; position?: number | null; hidden?: boolean }
}

/** PostgreSQL's report on a statement an SQL API refused to run. */
export interface SqlFailure { sqlstate: string; message: string; detail: string | null; hint: string | null; position: number | null }

/**
 * A call's details. requestExpired/authExpired: removed by the retention settings; requestError/externalAuthError: the
 * stored details could not be read back. Otherwise a null part was never recorded (or is withheld, see the trace).
 */
export interface CallDetails {
  request: CallRequestTrace | null; externalAuth: ExternalAuthTrace | null
  requestExpired?: boolean; authExpired?: boolean; requestError?: string | null; externalAuthError?: string | null
}

export class RequestError extends Error {
  /** The server's code, such as 40911; absent when the response held none. */
  code?: number
  readonly authorization?: AccessDecision
  readonly externalAuthTrace?: ExternalAuthTrace
  readonly sqlFailure?: SqlFailure

  constructor(message: string, externalAuthTrace?: ExternalAuthTrace, authorization?: AccessDecision, sqlFailure?: SqlFailure) {
    super(message)
    this.externalAuthTrace = externalAuthTrace
    this.authorization = authorization
    this.sqlFailure = sqlFailure
  }
}

/** Tenant members get only the ID, name and status; the connection settings are for administrators. */
export interface Datasource {
  id: number; name: string; host?: string; port?: number; database?: string; username?: string
  ssl?: 'disable' | 'require' | 'verify'; enabled: boolean; version: number
}

export interface XingchenConfig {
  baseUrl: string; appId: string; apiKey: string; publicKey: string; staffCodeBinding: string
  inputMappings: { parameter: string; variable: string }[]
  queryParam: string; conversationParam: string; responseMode: 'blocking' | 'streaming'
}
export const defaultXingchen = (): XingchenConfig => ({
  baseUrl: '', appId: '', apiKey: '', publicKey: '', staffCodeBinding: '_auth_staff_code',
  inputMappings: [{ parameter: 'q', variable: 'q' }], queryParam: 'q', conversationParam: 'conversation_id', responseMode: 'blocking',
})

export type ConnectionKind = 'EXTERNAL_AUTH' | 'XINGCHEN' | 'DATASKILL'
export interface DataSkillConfig {
  accessPolicies?: Record<keyof typeof STUDIO_ACTION_LABELS, AccessPolicy>
  baseUrl: string; serviceToken: string; authConnectionId: number | null
  staffCodeBinding: string; identityProvider: string; enabled: boolean
}
export interface ConnectionSummary {
  id: number; kind: ConnectionKind; name: string; version: number; createdAt: string; updatedAt: string
  /** shared: every tenant may use it; owned: it belongs to the current tenant rather than being shared by another. */
  shared: boolean; owned: boolean; usedByOtherTenants: number
  usedBy: { id: number; name: string }[]; bindings: ExternalAuthConfig['bindings']; inputHeader: string; inputPrefix: string
  usedByConnections: { id: number; name: string }[]; activeIntegration: boolean
}
export interface Connection extends Omit<ConnectionSummary, 'bindings' | 'inputHeader' | 'inputPrefix'> {
  config: ExternalAuthConfig | { baseUrl: string } | DataSkillConfig
  hasServiceToken?: boolean; serviceTokenSha256?: string
}
export const CONNECTION_LABELS: Record<ConnectionKind, string> = { EXTERNAL_AUTH: '身份服务', XINGCHEN: '星辰平台', DATASKILL: 'DataSkill Studio' }

export interface Project {
  id: number; name: string; description: string; version: number; apiCount: number
  createdAt: string; updatedAt: string
}

export interface Api {
  accessPolicy: AccessPolicy
  projectIds: number[]
  projectVersion?: number
  id?: number; name: string; code: string; path: string; method: 'GET' | 'POST'; auth: 'API_KEY' | 'PUBLIC' | 'EXTERNAL'
  authConnectionId: number | null
  xingchenConnectionId: number | null
  authConnectionName?: string | null
  xingchenConnectionName?: string | null
  externalAuth: ExternalAuthConfig | null
  xingchen: XingchenConfig | null
  userAgents: string[]; mode: Mode; datasourceId: number | null; sql: string | null; searchPath?: string | null
  params: Field[]; fields: Field[]; filters: string[]; keyFields: string[]; cron: string | null; cronTimezone: string | null; allowEmpty: boolean
  timeoutSeconds: number; maxRows: number; enabled: boolean; coalesce?: boolean; version?: number
  /** The accounts that change it besides administrators, and whether the signed-in user may. */
  owners?: string[]; editable?: boolean
  syncAt?: string | null; syncStatus?: string | null; syncCount?: number | null; syncError?: string | null; nextSyncAt?: string | null
}

/** What a user who may not change an API is told. */
export function viewOnlyNote(api: Api): string {
  if (api.mode === 'SQL') return '自助 SQL 接口由租户管理员配置，这里只能查看。'
  return api.owners?.length ? `该接口由 ${api.owners.join('、')} 负责，你只能查看；需要修改请联系负责人或租户管理员。`
    : '该接口还没有负责人，你只能查看；请联系租户管理员修改或指定负责人。'
}

export interface StoredRow { key: string; version: number; sorted: boolean; position: number; remark: string; data: Record<string, unknown> }

export const FIELD_TYPE_LABELS: Record<FieldType, string> = { string: '文本 string', integer: '整数 integer', decimal: '小数 decimal', boolean: '布尔 boolean', date: '日期 date', datetime: '时间 datetime' }
export const FIELD_TYPES: FieldType[] = ['string', 'integer', 'decimal', 'boolean', 'date', 'datetime']
export const MODE_LABELS: Record<Mode, string> = { REALTIME: '实时查询', SNAPSHOT: '定时同步', MANUAL: '手工维护', XINGCHEN: '星辰转发', SQL: '自助 SQL' }

interface Options { method?: string; body?: unknown; rawBody?: string; silent?: boolean; headers?: Record<string, string>; onTrace?: (trace: RequestTrace) => void }

/** Calls the admin API; failures show a message and reject. */
export async function request<T = unknown>(path: string, options: Options = {}): Promise<T> {
  const { method = 'GET', body, rawBody, silent = false } = options
  const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
  const tenant: Record<string, string> = session.tenant && path.startsWith('/admin/') ? { 'X-DataBridge-Tenant': session.tenant.code } : {}
  const headers = { 'X-Requested-With': 'DataBridge', ...tenant, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...options.headers }
  const recorder = options.onTrace ? createRequestTrace(method, new URL(path, window.location.href).toString(), headers, payload) : undefined
  if (recorder) options.onTrace?.({ ...recorder.trace })
  let failure: unknown
  try {
    const response = await fetch(path, { method, credentials: 'same-origin', headers, body: payload })
    if (response.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('auth-expired'))
    recorder?.received(response, null)
    const content = await response.text()
    recorder?.received(response, content)
    let result
    try { result = content ? JSON.parse(content) : undefined } catch {}
    if (!response.ok) {
      const message = result?.message || `请求失败 (${response.status})`
      if (!silent) ElMessage.error(message)
      const refused = new RequestError(message, result?.externalAuthTrace, result?.authorization, result?.error)
      refused.code = typeof result?.code === 'number' ? result.code : undefined
      throw refused
    }
    if (response.status === 204) return undefined as T
    if (result === undefined) {
      const message = '服务器返回的内容不是有效的 JSON'
      if (!silent) ElMessage.error(message)
      throw new RequestError(message)
    }
    return result as T
  } catch (error) {
    failure = error
    if (error instanceof RequestError) throw error
    // The request got no answer, or only part of it.
    const message = '无法连接服务器，请检查网络后重试'
    if (!silent) ElMessage.error({ message, grouping: true })
    failure = new RequestError(message)
    throw failure
  } finally {
    if (recorder) options.onTrace?.(recorder.finish(failure))
  }
}

// Test credentials stay in this browser tab only (sessionStorage), per account, tenant and identity service, so that
// testing one API after another does not ask again; signing out clears them.
const CREDENTIAL_PREFIX = 'databridge.testCredential.'
export const testCredentialKey = (connectionId: number) =>
  `${CREDENTIAL_PREFIX}${encodeURIComponent(session.account?.username ?? '')}/${session.tenant?.id ?? ''}/${connectionId}`
export function clearTestCredentials() {
  for (const key of Object.keys(sessionStorage)) if (key.startsWith(CREDENTIAL_PREFIX)) sessionStorage.removeItem(key)
}

export const formatTime = (value?: string | null) => value ? new Date(value).toLocaleString() : ''
export const formatTimeInZone = (value: string, timeZone: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).format(new Date(value))

export function display(value: unknown): string {
  if (value === null || value === undefined) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** Resolves to false instead of rejecting when the user cancels. */
export function confirm(message: string, title: string): Promise<boolean> {
  return ElMessageBox.confirm(message, title, { type: 'warning' }).then(() => true, () => false)
}

/** A size in bytes as B, KB, MB or GB (1024-based). */
export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value, unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++ }
  return `${unit ? size.toFixed(size >= 100 ? 0 : 1) : size} ${units[unit]}`
}

/** A duration in milliseconds as ms, s or min. */
export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`
  return `${Math.floor(value / 60_000)} min ${Math.round((value % 60_000) / 1000)} s`
}

/** Where a snapshot sync's time went (see SyncStats on the server). */
export interface SyncStats {
  stage: 'connect' | 'query' | 'prepare' | 'write' | 'index' | 'switch' | 'done'
  rows: number; written: number; batches: number
  connectMs: number; queryMs: number; prepareMs: number; writeMs: number; indexMs: number; waitMs: number; switchMs: number
  totalMs: number; rowsPerSecond: number | null; walPeakBytes: number; cleanupMs: number | null; failedStage: SyncStats['stage'] | null
}
export const SYNC_STAGES: Record<SyncStats['stage'], string> = {
  connect: '数据库连接', query: 'PostgreSQL 查询', prepare: '数据预处理', write: '快照写入', index: '筛选索引', switch: '快照切换', done: '完成',
}
