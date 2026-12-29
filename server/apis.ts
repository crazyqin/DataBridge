import { randomUUID } from 'node:crypto'
import { Cron } from 'croner'
import { ApiOwners } from './api-owners.ts'
import { ApiVersions, SERVER_ACTOR, type ApiVersionAction, type ChangeActor } from './api-versions.ts'
import { Connections } from './connections.ts'
import { Projects } from './projects.ts'
import { Directory, LEGACY_STAFF_NO } from './directory.ts'
import { AccessRuleSets } from './access-rules.ts'
import { Tenants } from './tenants.ts'
import { STAFF_PARAM_PREFIX, staffFieldsUsed, validatePolicy, type AccessDecision, type AccessPolicy } from './access.ts'
import { codeFromPath, MAX_CODE } from './api-code.ts'
import { decrypt, encrypt, type Config } from './config.ts'
import { writePause } from './checkpoint.ts'
import { now, rehearse, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError, notFound } from './errors.ts'
import { AUTH_PARAM_PREFIX, type ExternalAuthConfig, type QueryIdentity } from './external-auth.ts'
import { choice, flag, integer, list, NAME, names, text, type Cursor } from './input.ts'
import { isObject, parse, stringify, type Json, type JsonObject } from './json.ts'
import { emptyTiming, runQuery, runStatements, SourceError, type QueryTiming } from './query.ts'
import { Flights } from './singleflight.ts'
import type { Sources } from './sources.ts'
import { parseSql, positional } from './sql.ts'
import { filterSignature, keyOf, NULL_KEY, REMARK_FIELD, type RowFilter } from './row-data.ts'
import { BuildCancelled, compare, emptyProgress, filterKeys, pause, RowStore, sortedOrder, type IndexedApi, type IndexState, type WriteProgress } from './row-store.ts'
import type { OpenResult } from './row-worker.ts'
import { convertOptional, FIELD_TYPES, rowKey, type Field, type FieldType } from './values.ts'
import { validateXingchen, type XingchenConfig } from './xingchen.ts'

export const MODES = ['REALTIME', 'SNAPSHOT', 'MANUAL', 'XINGCHEN', 'SQL'] as const
export type Mode = (typeof MODES)[number]

export interface Api {
  accessPolicy: AccessPolicy
  id: number
  tenantId: number
  name: string
  code: string
  /** The accounts that may change the API besides administrators (see ApiOwners). */
  owners: string[]
  projectIds: number[]
  projectVersion: number
  path: string
  method: 'GET' | 'POST'
  auth: 'API_KEY' | 'PUBLIC' | 'EXTERNAL'
  authConnectionId: number | null
  xingchenConnectionId: number | null
  authConnectionName: string | null
  xingchenConnectionName: string | null
  externalAuth: ExternalAuthConfig | null
  xingchen: XingchenConfig | null
  userAgents: string[]
  mode: Mode
  datasourceId: number | null
  sql: string | null
  /** SQL APIs: the schemas searched for unqualified names, as for SET search_path. */
  searchPath: string | null
  params: Field[]
  fields: Field[]
  filters: string[]
  keyFields: string[]
  /** The key fields the current snapshot's row keys were made with; null before the first sync. */
  rowKeyFields: string[] | null
  cron: string | null
  cronTimezone: string | null
  allowEmpty: boolean
  timeoutSeconds: number
  maxRows: number
  enabled: boolean
  /** Realtime APIs: identical calls in flight wait for the running one's result instead of querying again. */
  coalesce: boolean
  version: number
  syncAt: string | null
  syncStatus: string | null
  syncCount: number | null
  syncError: string | null
  nextSyncAt?: string | null
  createdAt: string
  updatedAt: string
}

/**
 * Where a snapshot sync's time went, in milliseconds. The stages follow one another, so their times add up; total
 * runs from the start until the new snapshot is current, and what it holds beyond the stages is time the sync left
 * to other requests between its transactions. Removing the previous snapshot happens afterwards (cleanupMs).
 */
export interface SyncStats extends WriteProgress {
  stage: 'connect' | 'query' | 'prepare' | 'write' | 'index' | 'switch' | 'done'
  rows: number
  /** Waiting for a pooled connection or opening one. */
  connectMs: number
  /** Running the SQL and reading its rows. */
  queryMs: number
  /** Converting rows, row keys, sorting and the check for duplicate keys. */
  prepareMs: number
  switchMs: number
  totalMs: number
  rowsPerSecond: number | null
  cleanupMs: number | null
  failedStage: SyncStats['stage'] | null
}

const emptySyncStats = (): SyncStats => ({ ...emptyProgress('connect'), stage: 'connect', rows: 0, connectMs: 0, queryMs: 0, prepareMs: 0,
  switchMs: 0, totalMs: 0, rowsPerSecond: null, cleanupMs: null, failedStage: null })

/** How an open call runs its query; without requestId it is not counted or joined with identical calls. */
export interface CallOptions {
  requestId?: string
  timing?: QueryTiming
  /** Takes the tenant's query slot; a call that waits for an identical one in flight needs none. */
  slot?: () => (() => void) | undefined
  /** Told the request ID of the identical call whose result this one takes. */
  joined?: (leader: string) => void
  /** The caller's own: when it aborts, the call stops waiting (499); its query is cancelled once nobody waits for it. */
  signal?: AbortSignal
}

export type Row = Record<string, Json>
export interface PageResult { rows: Row[]; total: number; page: number; pageSize: number }

/** The rows of an open call on stored data, as returned by the row worker. */
function storedRows(result: OpenResult): Row[] {
  return parse(`[${Buffer.concat(result.chunks).toString()}]`) as Row[]
}

interface ApiRow {
  access_policy: string
  project_version: number
  id: number; tenant_id: number; name: string; code: string; path: string; method: Api['method']; auth: Api['auth']; user_agents: string
  xingchen: string | null; auth_connection_id: number | null; xingchen_connection_id: number | null
  mode: Mode; datasource_id: number | null; sql_text: string | null; search_path: string | null; params: string; fields: string; filters: string
  key_fields: string; row_key_fields: string | null; cron: string | null; cron_timezone: string | null; allow_empty: number; timeout_seconds: number; max_rows: number; enabled: number; coalesce_requests: number
  version: number; sync_at: string | null; sync_status: string | null; sync_count: number | null; sync_error: string | null
  created_at: string; updated_at: string
}

const toApi = (row: ApiRow, config: Config, connections: Connections, projects: Projects, owners: ApiOwners): Api => {
  const auth = row.auth_connection_id ? connections.load(row.auth_connection_id, 'EXTERNAL_AUTH') : null
  const platform = row.xingchen_connection_id ? connections.load(row.xingchen_connection_id, 'XINGCHEN') : null
  const application = row.xingchen ? parse(decrypt(config.secretKey, row.xingchen)) as unknown as XingchenConfig : null
  return ({
  accessPolicy: JSON.parse(row.access_policy),
  id: row.id, tenantId: row.tenant_id, name: row.name, code: row.code, path: row.path, method: row.method, auth: row.auth,
  owners: owners.of(row.id), projectIds: projects.idsForApi(row.id), projectVersion: row.project_version,
  authConnectionId: row.auth_connection_id, xingchenConnectionId: row.xingchen_connection_id,
  authConnectionName: auth?.name ?? null, xingchenConnectionName: platform?.name ?? null,
  externalAuth: auth ? auth.config as ExternalAuthConfig : null,
  xingchen: application ? { ...application, ...(platform?.config ?? {}) } : null,
  userAgents: JSON.parse(row.user_agents), mode: row.mode, datasourceId: row.datasource_id, sql: row.sql_text, searchPath: row.search_path,
  params: JSON.parse(row.params), fields: JSON.parse(row.fields), filters: JSON.parse(row.filters),
  keyFields: JSON.parse(row.key_fields), rowKeyFields: row.row_key_fields === null ? null : JSON.parse(row.row_key_fields), cron: row.cron, cronTimezone: row.cron_timezone, allowEmpty: row.allow_empty === 1,
  timeoutSeconds: row.timeout_seconds, maxRows: row.max_rows, enabled: row.enabled === 1, coalesce: row.coalesce_requests === 1, version: row.version,
  syncAt: row.sync_at, syncStatus: row.sync_status, syncCount: row.sync_count, syncError: row.sync_error,
  createdAt: row.created_at, updatedAt: row.updated_at,
  })
}

const PG_TYPES: Record<FieldType, string> = {
  string: 'text', integer: 'int8', decimal: 'numeric', boolean: 'bool', date: 'date', datetime: 'timestamp',
}

/** Schema names separated by commas, as written in SET search_path. */
const SEARCH_PATH = /^\s*("[^"\x00-\x1f]+"|[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*)(\s*,\s*("[^"\x00-\x1f]+"|[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*))*\s*$/

const own = (object: JsonObject, key: string): Json | undefined => Object.hasOwn(object, key) ? object[key] : undefined

/** PostgreSQL's errors for a text that does not convert to a type or does not fit in it. */
const NOT_CONVERTED = /^22(P02|003|007|008):/

/**
 * A text parameter that the SQL converts itself (:start_date::date) and that does not convert is the caller's mistake,
 * not a failure of the data source. PostgreSQL quotes the text it could not use, which tells it from bad stored data.
 */
function blameParameter(error: unknown, params: Field[], input: JsonObject): never {
  if (error instanceof SourceError && NOT_CONVERTED.test(error.detail)) {
    const param = params.find(({ name, type }) => {
      const value = type === 'string' ? own(input, name) : undefined
      return typeof value === 'string' && error.detail.includes(`"${value}"`)
    })
    if (param) throw new SourceError(400, `参数 ${param.name} 的值无效，无法转换为所需的类型`, error.detail)
  }
  throw error
}

function schema(input: JsonObject, key: string, label: string): Field[] {
  const fields = list(input, key, label).map(item => {
    if (!isObject(item) || typeof item.name !== 'string' || !NAME.test(item.name)) throw bad(`${label}中的字段名无效`)
    if (!FIELD_TYPES.includes(item.type as FieldType)) throw bad(`${label}中 ${item.name} 的类型无效`)
    if (item.required !== undefined && typeof item.required !== 'boolean') throw bad(`${label}中 ${item.name} 的必填标记无效`)
    return { name: item.name, type: item.type as FieldType, required: item.required === true }
  })
  if (new Set(fields.map(field => field.name)).size !== fields.length) throw bad(`${label}包含重复的字段名`)
  if (fields.length > 200) throw bad(`${label}最多 200 个字段`)
  return fields
}

function userAgentRules(input: JsonObject): string[] {
  const rules = [...new Set(list(input, 'userAgents', 'User-Agent 规则').map(rule => {
    if (typeof rule !== 'string') throw bad('User-Agent 规则必须是字符串')
    return rule.trim()
  }).filter(Boolean))]
  const invalid = rules.find(rule => rule.length > 512 || rule === '*' || /[\x00-\x1f\x7f]/.test(rule) || rule.slice(0, -1).includes('*'))
  if (invalid !== undefined || rules.length > 20) throw bad('User-Agent 规则无效：最多 20 条，* 只能出现在末尾')
  return rules
}

export function userAgentAllowed(rules: string[], userAgent: string | undefined): boolean {
  if (!rules.length) return true
  if (!userAgent) return false
  return rules.some(rule => rule.endsWith('*') ? userAgent.startsWith(rule.slice(0, -1)) : userAgent === rule)
}

function toPg(value: Json): string | null {
  if (value === null) return null
  if (JSON.isRawJSON(value)) return value.rawJSON
  return String(value)
}

export class Apis {
  readonly directory: Directory
  readonly ruleSets: AccessRuleSets
  readonly connections: Connections
  readonly projects: Projects
  readonly tenants: Tenants
  readonly versions: ApiVersions
  readonly owners: ApiOwners
  private readonly jobs = new Map<number, Cron>()
  private readonly syncing = new Set<number>()
  /** The syncs running now, by API: their sync_log row and how far they got. */
  private readonly progress = new Map<number, { logId: number; started: number; stats: SyncStats }>()
  private readonly purging = new Set<number>()
  private readonly removing = new Set<number>()
  /** Snapshot filter indexes being rebuilt after a filter change; a sync cancels the rebuild and writes its own. */
  private readonly rebuilding = new Map<number, { cancelled: boolean; done: Promise<void> }>()
  private readonly store: RowStore
  /** Identical realtime calls in flight (see Flights). */
  readonly flights = new Flights()
  private readonly db: Db
  private readonly sources: Sources
  private readonly config: Config

  constructor(db: Db, sources: Sources, config: Config) {
    this.db = db
    this.sources = sources
    this.config = config
    this.connections = new Connections(db, config)
    this.projects = new Projects(db)
    this.tenants = new Tenants(db)
    this.directory = new Directory(db, sources, config)
    this.ruleSets = new AccessRuleSets(db)
    this.versions = new ApiVersions(db)
    this.owners = new ApiOwners(db)
    this.store = new RowStore(db, config.dbFile)
  }

  // ---- configuration ----

  list(tenantId: number): Api[] {
    return (this.db.prepare('SELECT * FROM api WHERE tenant_id = ? ORDER BY id DESC').all(tenantId) as unknown as ApiRow[])
      .map(row => this.withSchedule(toApi(row, this.config, this.connections, this.projects, this.owners)))
  }

  /** An API of the tenant; another tenant's is reported as missing. */
  get(tenantId: number, id: number): Api {
    const api = this.load(id)
    if (api.tenantId !== tenantId) throw notFound('API 不存在')
    return api
  }

  /** Any tenant's API, for the scheduler and for work on an API whose tenant was already checked. */
  private load(id: number): Api {
    const row = this.db.prepare('SELECT * FROM api WHERE id = ?').get(id) as ApiRow | undefined
    if (!row) throw notFound('API 不存在')
    return this.withSchedule(toApi(row, this.config, this.connections, this.projects, this.owners))
  }

  /** Paths are unique across tenants, so the path alone finds the API and with it the tenant. */
  findOpen(path: string, method: string): Api | undefined {
    const row = this.db.prepare(`SELECT api.* FROM api JOIN tenant ON tenant.id = api.tenant_id AND tenant.status = 'ACTIVE'
      WHERE path = ? AND method = ? AND enabled = 1`).get(path, method) as ApiRow | undefined
    return row && toApi(row, this.config, this.connections, this.projects, this.owners)
  }

  private withSchedule(api: Api): Api {
    const next = this.jobs.get(api.id)?.nextRun()
    return api.mode === 'SNAPSHOT'
      ? { ...api, cronTimezone: api.cronTimezone || this.config.timezone, nextSyncAt: next ? next.toISOString() : null }
      : api
  }

  syncHistory(tenantId: number, id: number, { before, limit }: Cursor = { before: undefined, limit: 50 }) {
    const api = this.get(tenantId, id)
    if (api.mode !== 'SNAPSHOT') throw bad('只有定时同步模式的 API 有同步记录')
    const items = this.db.prepare(`SELECT id, started_at AS startedAt, finished_at AS finishedAt,
      trigger, status, row_count AS rowCount, error, stats FROM sync_log WHERE api_id = ? AND id < ?
      ORDER BY id DESC LIMIT ?`).all(id, before ?? Number.MAX_SAFE_INTEGER, limit + 1) as {
      id: number; startedAt: string; finishedAt: string | null; trigger: string; status: string; rowCount: number | null; error: string | null
      stats: string | null
    }[]
    const running = this.progress.get(id)
    return {
      items: items.slice(0, limit).map(item => ({ ...item,
        // A running sync shows how far it got; totalMs is the time so far.
        stats: running?.logId === item.id ? { ...running.stats, totalMs: Math.round(performance.now() - running.started) }
          : item.stats === null ? null : JSON.parse(item.stats) as SyncStats })),
      nextBefore: items.length > limit ? items[limit - 1].id : null,
    }
  }

  /** Validates a submitted configuration; the result is what gets stored. */
  validate(tenantId: number, input: JsonObject) {
    const mode = choice(input, 'mode', '数据模式', MODES)
    // SQL APIs run the statement each call brings; the API only names the database account and the limits.
    const statements = mode === 'SQL'
    const sourced = mode === 'REALTIME' || mode === 'SNAPSHOT'
    const parameters = mode === 'REALTIME' || mode === 'XINGCHEN'
    // Identity and platform settings come from shared connections only.
    const connection = (key: string, label: string) => {
      if (input[key] == null) throw bad(`请选择${label}`)
      return integer(input, key, label, 1, Number.MAX_SAFE_INTEGER)
    }
    const authConnectionId = input.auth === 'EXTERNAL' ? connection('authConnectionId', '身份服务连接') : null
    const xingchenConnectionId = mode === 'XINGCHEN' ? connection('xingchenConnectionId', '星辰平台连接') : null
    const values = {
      name: text(input, 'name', '接口名称', { max: 100 }),
      // Blank: save makes one from the path.
      code: text(input, 'code', '接口编码', { max: MAX_CODE, optional: true, pattern: /^[A-Za-z][A-Za-z0-9_]*$/ }),
      path: text(input, 'path', '接口路径', { max: 300, pattern: /^\/open(\/[A-Za-z0-9_-]+)+$/ }),
      method: statements ? 'POST' as const : choice(input, 'method', '请求方式', ['GET', 'POST'] as const, 'GET'),
      auth: choice(input, 'auth', '访问方式', ['API_KEY', 'PUBLIC', 'EXTERNAL'] as const, 'API_KEY'),
      authConnectionId, xingchenConnectionId,
      externalAuth: authConnectionId ? this.connections.auth(tenantId, authConnectionId) : null,
      userAgents: userAgentRules(input),
      mode,
      datasourceId: sourced || statements ? integer(input, 'datasourceId', '数据源', 1, Number.MAX_SAFE_INTEGER) : null,
      sql: sourced ? text(input, 'sql', 'SQL', { max: 100_000 }) : null,
      searchPath: statements ? text(input, 'searchPath', '默认 search_path', { max: 500, optional: true, pattern: SEARCH_PATH }) || null : null,
      params: parameters ? schema(input, 'params', '请求参数') : [],
      fields: parameters || statements ? [] : schema(input, 'fields', '字段定义'),
      filters: parameters || statements ? [] : names(input, 'filters', '过滤字段'),
      keyFields: mode === 'SNAPSHOT' ? names(input, 'keyFields', '唯一键') : [],
      cron: mode === 'SNAPSHOT' ? text(input, 'cron', '同步 Cron', { max: 100 }) : null,
      cronTimezone: mode === 'SNAPSHOT'
        ? text({ cronTimezone: input.cronTimezone ?? this.config.timezone }, 'cronTimezone', '同步时区', { max: 100 }) : null,
      allowEmpty: mode === 'SNAPSHOT' && flag(input, 'allowEmpty', '空结果覆盖', false),
      timeoutSeconds: statements ? integer(input, 'timeoutSeconds', '请求超时', 1, 300, 60)
        : sourced || mode === 'XINGCHEN' ? integer(input, 'timeoutSeconds', '请求超时', 1, 120, mode === 'XINGCHEN' ? 60 : 10) : 10,
      maxRows: statements ? integer(input, 'maxRows', '最大行数', 1, 10_000, 1000) : integer(input, 'maxRows', '最大行数', 1, 1_000_000, 10_000),
      enabled: flag(input, 'enabled', '启用状态', false),
      coalesce: mode === 'REALTIME' && flag(input, 'coalesce', '合并相同请求', false),
    }
    if (mode === 'XINGCHEN' && values.auth !== 'EXTERNAL') throw bad('星辰转发必须使用外部身份验证获取工号')
    if (statements && values.auth !== 'EXTERNAL') throw bad('自助 SQL 接口必须使用外部身份验证，以便识别每个调用人')
    const xingchen = xingchenConnectionId ? validateXingchen({ ...(isObject(input.xingchen) ? input.xingchen : {}),
      ...this.connections.platform(tenantId, xingchenConnectionId) }, values.params, values.externalAuth) : null
    const authBindings = values.externalAuth?.bindings ?? []
    if (values.auth === 'EXTERNAL' && values.params.some(param => param.name.startsWith(AUTH_PARAM_PREFIX))) {
      throw bad(`${AUTH_PARAM_PREFIX} 开头的参数由外部身份验证提供，不能声明为请求参数`)
    }
    if (values.auth === 'EXTERNAL' && values.params.some(param => param.name.startsWith(STAFF_PARAM_PREFIX))) {
      throw bad(`${STAFF_PARAM_PREFIX} 开头的参数由人员目录提供，不能声明为请求参数`)
    }
    let staffFields: string[] = []
    if (values.datasourceId !== null) this.sources.get(tenantId, values.datasourceId)
    const accessPolicy = validatePolicy(input.accessPolicy, { ruleSets: true })
    if (accessPolicy.ruleSetId != null) this.ruleSets.get(tenantId, accessPolicy.ruleSetId)
    if (values.sql !== null) {
      const { names: used } = parseSql(values.sql)
      const declared = [...values.params, ...(mode === 'REALTIME' ? authBindings : [])].map(param => param.name)
      // Fields of the caller's directory record, found by the staff number the identity service returns.
      const staff = used.filter(name => name.startsWith(STAFF_PARAM_PREFIX) && !declared.includes(name))
      if (staff.length && mode === 'REALTIME') {
        if (values.auth !== 'EXTERNAL') throw bad(`人员目录参数 :${staff[0]} 需要外部身份验证：按身份服务返回的工号在人员目录中找到调用人`)
        if (staff.includes(STAFF_PARAM_PREFIX + LEGACY_STAFF_NO)) {
          throw bad(`工号请直接使用身份服务提供的参数（如 :${accessPolicy.staffBinding || '_auth_staff_code'}），人员目录不再提供 :${STAFF_PARAM_PREFIX}${LEGACY_STAFF_NO}`)
        }
        const { directory, parameters } = this.directory.parameters(tenantId)
        if (!directory.configured) throw bad('请先配置人员目录，再使用人员目录参数')
        const missing = staff.find(name => !parameters.some(param => param.name === name))
        if (missing) throw bad(`人员目录没有参数 :${missing}，请先在「人员目录 → 同步配置」中添加扩展字段`)
        declared.push(...staff)
        staffFields = staff
      }
      const undeclared = used.find(name => !declared.includes(name))
      if (undeclared) throw bad(mode === 'SNAPSHOT' ? '定时同步的 SQL 不能包含参数' : `SQL 使用了未定义的参数 :${undeclared}`)
      // A shared identity service offers more fields than one API uses; only request parameters must all be used.
      const unused = values.params.map(param => param.name).find(name => !used.includes(name) && !(isObject(input.accessPolicy) && input.accessPolicy.enabled && input.accessPolicy.staffBinding === name))
      if (unused) throw bad(`参数 ${unused} 没有在 SQL 中使用`)
    }
    if (mode === 'MANUAL' && !values.fields.length) throw bad('手工维护模式需要至少一个字段')
    if (mode === 'SNAPSHOT' && !values.keyFields.length) throw bad('定时同步模式需要唯一键')
    const unknownFilter = values.filters.find(name => !values.fields.some(field => field.name === name))
    if (unknownFilter) throw bad(`过滤字段 ${unknownFilter} 需要先在字段定义中声明类型`)
    if (values.cron !== null) {
      let next: Date | null
      try {
        new Intl.DateTimeFormat('en', { timeZone: values.cronTimezone! })
      } catch {
        throw bad('同步时区无效，请填写 IANA 时区，如 Asia/Shanghai')
      }
      try {
        next = new Cron(values.cron, { paused: true, timezone: values.cronTimezone! }).nextRun()
      } catch {
        throw bad('Cron 表达式无效')
      }
      if (!next) throw bad('Cron 表达式永远不会触发')
    }
    if (values.auth !== 'EXTERNAL' && accessPolicy.enabled) throw bad('人员授权仅适用于外部身份验证')
    if (statements && !accessPolicy.enabled) throw bad('自助 SQL 接口必须开启人员授权，指定哪些人可以调用')
    // The caller's staff number mapping is kept with the policy; it is needed for authorization and directory fields.
    const staffBound = authBindings.some(binding => binding.name === accessPolicy.staffBinding && binding.type === 'string')
    if (staffFields.length && !staffBound) throw bad('使用人员目录参数需要选择调用人工号映射（身份服务返回的 string 类型工号）')
    if (!accessPolicy.enabled && !staffFields.length && !staffBound) accessPolicy.staffBinding = ''
    if (accessPolicy.enabled) {
      if (!staffBound) throw bad('人员授权必须选择 string 类型的调用人工号映射')
      if (xingchen && xingchen.staffCodeBinding !== accessPolicy.staffBinding) throw bad('星辰转发与人员授权必须使用同一个工号映射')
      if (values.enabled && !this.directory.effectiveVersion(tenantId)) throw bad('请先成功同步人员目录，再启用人员授权接口')
    }
    return { ...values, xingchen, accessPolicy }
  }

  /**
   * dryRun: everything a save does and checks, stored rows included, is undone again; returns the API as it would be.
   * action: what the version kept of a changed API is called.
   */
  save(tenantId: number, id: number | undefined, input: JsonObject, actor: ChangeActor = SERVER_ACTOR,
       { dryRun = false, action = 'UPDATE' }: { dryRun?: boolean; action?: ApiVersionAction } = {}): Api {
    const existing = id === undefined ? undefined : this.get(tenantId, id)
    if (id !== undefined) this.assertPresent(id)
    const v = this.validate(tenantId, { ...input, accessPolicy: input.accessPolicy ?? (existing
      ? existing.accessPolicy as unknown as Json : { enabled: input.auth === 'EXTERNAL' }) })
    this.tenants.checkPath(tenantId, v.path)
    const time = now()
    let rows: 'cleared' | 'stale' | undefined
    const write = () => {
      if (id !== undefined) {
        if (this.load(id).version !== integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)) throw conflict('API 配置已被修改，请刷新后再保存')
      }
      const application = v.xingchen ? (({ baseUrl: _baseUrl, ...app }) => app)(v.xingchen) : null
      const code = v.code || this.freeCode(v.path, id)
      const columns = [v.name, code, v.path, v.method, v.auth, stringify(v.userAgents), v.mode, v.datasourceId, v.sql,
        stringify(v.params), stringify(v.fields), stringify(v.filters), stringify(v.keyFields), v.cron, v.cronTimezone, v.allowEmpty ? 1 : 0,
        v.timeoutSeconds, v.maxRows, v.enabled ? 1 : 0,
        application ? encrypt(this.config.secretKey, stringify(application)) : null, v.authConnectionId, v.xingchenConnectionId]
      if (this.db.prepare('SELECT 1 FROM api WHERE code = ? AND id IS NOT ?').get(code, id ?? null)) throw conflict('接口编码已存在')
      if (this.db.prepare('SELECT 1 FROM api WHERE path = ? AND method = ? AND id IS NOT ?').get(v.path, v.method, id ?? null)) {
        throw conflict('相同路径和请求方式的接口已存在')
      }
      if (id === undefined) {
        // Above every ID ever used, including deleted APIs whose calls are still in the log (see migration 20).
        const apiId = (this.db.prepare(`UPDATE api_sequence SET last_id = max(last_id, (SELECT coalesce(max(id), 0) FROM api)) + 1
          WHERE id = 1 RETURNING last_id`).get() as { last_id: number }).last_id
        this.db.prepare(`INSERT INTO api (id, name, code, path, method, auth, user_agents, mode, datasource_id, sql_text,
          params, fields, filters, key_fields, cron, cron_timezone, allow_empty, timeout_seconds, max_rows, enabled, xingchen, auth_connection_id, xingchen_connection_id, created_at, updated_at, tenant_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(apiId, ...columns, time, time, tenantId)
        this.db.prepare('UPDATE api SET access_policy = ?, search_path = ?, coalesce_requests = ? WHERE id = ?')
          .run(JSON.stringify(v.accessPolicy), v.searchPath, v.coalesce ? 1 : 0, apiId)
        // Manual data starts empty and fully indexed; a snapshot's index comes with its first sync.
        if (v.mode === 'MANUAL') this.store.reindexInPlace({ id: apiId, fields: v.fields, filters: v.filters })
        if (input.projectIds !== undefined) this.projects.assign(tenantId, apiId, input.projectIds)
        if (actor.username !== null) this.owners.add(apiId, actor.username)
        this.versions.record(apiId, 'CREATE', actor)
        return apiId
      }
      const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
      const current = this.load(id)
      if (current.version !== version) throw conflict('API 配置已被修改，请刷新后再保存')
      if (input.projectIds !== undefined) this.projects.assign(tenantId, id, input.projectIds, integer(input, 'projectVersion', '项目归类版本', 1, Number.MAX_SAFE_INTEGER))
      this.db.prepare(`UPDATE api SET name = ?, code = ?, path = ?, method = ?, auth = ?, user_agents = ?, mode = ?,
        datasource_id = ?, sql_text = ?, params = ?, fields = ?, filters = ?, key_fields = ?, cron = ?, cron_timezone = ?, allow_empty = ?,
        timeout_seconds = ?, max_rows = ?, enabled = ?, xingchen = ?, auth_connection_id = ?, xingchen_connection_id = ?, version = version + 1, updated_at = ? WHERE id = ?`).run(...columns, time, id)
      const stored: IndexedApi = { id, fields: v.fields, filters: v.filters }
      const filtersChanged = filterSignature(current.fields, current.filters) !== filterSignature(v.fields, v.filters)
      if (current.mode !== v.mode) {
        // Stored rows of the old mode are removed in the background.
        this.store.clear(stored)
        this.db.prepare('UPDATE api SET sync_at = NULL, sync_status = NULL, sync_count = NULL, sync_error = NULL, row_key_fields = NULL WHERE id = ?').run(id)
        rows = 'cleared'
      } else if (v.mode === 'MANUAL') {
        const fieldsChanged = stringify(current.fields) !== stringify(v.fields)
        if (fieldsChanged) this.migrateManualRows(id, v.fields)
        if (fieldsChanged || filtersChanged || this.store.missing(stored, true).length) this.store.reindexInPlace(stored)
      } else if (v.mode === 'SNAPSHOT' && filtersChanged) {
        // Indexes of fields that stay filters are kept; the missing ones are built in the background.
        this.store.retire(stored)
        rows = 'stale'
      }
      this.db.prepare('UPDATE api SET access_policy = ?, search_path = ?, coalesce_requests = ? WHERE id = ?')
        .run(JSON.stringify(v.accessPolicy), v.searchPath, v.coalesce ? 1 : 0, id)
      this.versions.record(id, action, actor)
      return id
    }
    if (dryRun) return rehearse(this.db, () => this.load(write()))
    const saved = transaction(this.db, write)
    this.schedule(saved)
    if (rows === 'cleared' || rows === 'stale') this.store.collect(saved)
    if (rows === 'stale') this.ensureIndex(saved)
    return this.load(saved)
  }

  /** Re-validates stored manual rows against changed fields; a row that no longer fits aborts the save. */
  private migrateManualRows(id: number, fields: Field[]) {
    const generation = this.store.generation(id)
    const rows = this.db.prepare('SELECT row_key, data FROM api_row WHERE api_id = ? AND generation = ? ORDER BY position')
      .all(id, generation) as { row_key: string; data: string }[]
    const update = this.db.prepare('UPDATE api_row SET data = ?, version = version + 1, updated_at = ? WHERE api_id = ? AND generation = ? AND row_key = ?')
    rows.forEach((row, index) => {
      let data: string
      try {
        data = stringify(this.normalizeManual(fields, parse(row.data) as JsonObject, false))
      } catch (error) {
        throw conflict(`第 ${index + 1} 条记录不符合新的字段定义：${(error as Error).message}`)
      }
      if (data !== row.data) update.run(data, now(), id, generation, row.row_key)
    })
  }

  /** A code from the path that no other API of any tenant has: customer_list, then customer_list_2 and so on. */
  private freeCode(path: string, id: number | undefined): string {
    const base = codeFromPath(path)
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? '' : `_${index}`
      const code = base.slice(0, MAX_CODE - suffix.length) + suffix
      if (!this.db.prepare('SELECT 1 FROM api WHERE code = ? AND id IS NOT ?').get(code, id ?? null)) return code
    }
  }

  setEnabled(tenantId: number, id: number, enabled: boolean, actor: ChangeActor = SERVER_ACTOR): Api {
    const current = this.get(tenantId, id)
    this.assertPresent(id)
    if (enabled) this.validate(tenantId, { ...current, enabled } as unknown as JsonObject)
    transaction(this.db, () => {
      this.db.prepare('UPDATE api SET enabled = ?, version = version + 1, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, now(), id)
      this.versions.record(id, enabled ? 'ENABLE' : 'DISABLE', actor)
    })
    this.schedule(id)
    return this.load(id)
  }

  /** Copies configuration into a disabled API; save creates fresh metadata and no stored data. */
  copy(tenantId: number, id: number, actor: ChangeActor = SERVER_ACTOR): Api {
    const original = this.get(tenantId, id)
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? '_copy' : `_copy_${index}`
      const label = index === 1 ? '（副本）' : `（副本 ${index}）`
      const code = original.code.slice(0, 100 - suffix.length) + suffix
      const path = original.path.slice(0, 300 - suffix.length) + suffix
      const name = original.name.slice(0, 100 - label.length) + label
      // Codes and paths are unique across tenants; names only matter within the tenant.
      if (this.db.prepare('SELECT 1 FROM api WHERE code = ? OR (path = ? AND method = ?) OR (name = ? AND tenant_id = ?)')
        .get(code, path, original.method, name, tenantId)) continue
      return this.save(tenantId, undefined, { ...original, name, code, path, enabled: false } as unknown as JsonObject, actor)
    }
  }

  /**
   * Deletes an API. Its stored rows go first, in short transactions: deleting the API row would remove them all in
   * one statement, which for a large snapshot holds every request up. Meanwhile the API is disabled and cannot be
   * changed; a restart finishes the removal (api_removal).
   */
  async remove(tenantId: number, id: number, actor: ChangeActor = SERVER_ACTOR) {
    this.get(tenantId, id)
    if (this.removing.has(id)) throw conflict('接口正在删除')
    transaction(this.db, () => {
      this.db.prepare('UPDATE api SET enabled = 0, version = version + 1, updated_at = ? WHERE id = ?').run(now(), id)
      this.db.prepare('INSERT OR IGNORE INTO api_removal (api_id, started_at) VALUES (?, ?)').run(id, now())
      this.versions.record(id, 'DELETE', actor)
    })
    this.schedule(id)
    await this.finishRemoval(id)
  }

  private async finishRemoval(id: number) {
    if (this.removing.has(id)) return
    this.removing.add(id)
    try {
      await this.stopRebuild(id)
      // A sync that started before finishes or fails first (the version changed, so it fails at its next transaction).
      while (this.syncing.has(id) || this.store.writing(id)) await new Promise(resolve => setTimeout(resolve, 200))
      await this.purgeRows(id)
      if (this.store.closed) return
      this.db.prepare('DELETE FROM api WHERE id = ?').run(id)
    } finally {
      this.removing.delete(id)
    }
  }

  /** Deletes an API's stored rows and filter keys, a chunk at a time. */
  private async purgeRows(id: number) {
    const rows = this.db.prepare('DELETE FROM api_row WHERE rowid IN (SELECT rowid FROM api_row WHERE api_id = ? LIMIT 2000)')
    const keys = this.db.prepare(`DELETE FROM api_row_filter WHERE (api_id, generation, name, type, value, row_key) IN (
      SELECT api_id, generation, name, type, value, row_key FROM api_row_filter WHERE api_id = ? LIMIT 4000)`)
    while (!this.store.closed && Number(rows.run(id).changes) + Number(keys.run(id).changes) > 0) await writePause(this.db)
  }

  /** Changes to an API being deleted are refused. */
  private assertPresent(id: number) {
    if (this.removing.has(id) || this.db.prepare('SELECT 1 FROM api_removal WHERE api_id = ?').get(id)) throw conflict('接口正在删除')
  }

  // ---- scheduling ----

  startSchedules() {
    this.db.prepare(`UPDATE api SET sync_status = 'FAILED', sync_error = '服务重启，同步中断'
      WHERE id IN (SELECT api_id FROM sync_log WHERE status = 'RUNNING')`).run()
    this.db.prepare("UPDATE sync_log SET status = 'FAILED', finished_at = ?, error = '服务重启，同步中断' WHERE status = 'RUNNING'").run(now())
    for (const { id } of this.db.prepare("SELECT id FROM api WHERE mode = 'SNAPSHOT' AND enabled = 1").all() as { id: number }[]) {
      this.schedule(id)
    }
    this.prepareRows()
    // A restart interrupted these deletions.
    for (const { id } of this.db.prepare("SELECT id FROM tenant WHERE status = 'DELETING'").all() as { id: number }[]) void this.purgeTenant(id)
    for (const { id } of this.db.prepare('SELECT api_id AS id FROM api_removal').all() as { id: number }[]) {
      void this.finishRemoval(id).catch(error => { if (this.db.isOpen) console.error(`Deleting API ${id} failed:`, error) })
    }
  }

  stopSchedules() {
    this.directory.stop()
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
  }

  // ---- tenants ----

  /** Changes a tenant's status together with its scheduled snapshot and directory syncs. */
  setTenantStatus(tenantId: number, status: 'ACTIVE' | 'DISABLED') {
    // Its directory would no longer be synced, and the others would go on admitting people who have left.
    if (status === 'DISABLED' && this.directory.get(tenantId).usedByOtherTenants) {
      throw conflict('其他租户正在使用该租户共享的人员目录，停用后目录不再更新。请先让它们改用自己的目录')
    }
    const tenant = this.tenants.setStatus(tenantId, status)
    for (const { id } of this.db.prepare('SELECT id FROM api WHERE tenant_id = ?').all(tenantId) as { id: number }[]) this.schedule(id)
    this.directory.schedule(tenantId)
    return tenant
  }

  /** A disabled tenant disappears at once; its data is removed in the background. The promise settles when it is gone. */
  deleteTenant(tenantId: number): Promise<void> {
    if (this.connections.sharedInUse(tenantId)) throw conflict('其他租户正在使用该租户共享的连接，请先让它们更换连接')
    if (this.directory.get(tenantId).usedByOtherTenants) throw conflict('其他租户正在使用该租户共享的人员目录，请先让它们改用自己的目录')
    this.tenants.markDeleting(tenantId)
    return this.purgeTenant(tenantId)
  }

  /** Stored rows go in short transactions, as when old generations are removed, so calls are not held up. */
  private async purgeTenant(tenantId: number) {
    if (this.purging.has(tenantId)) return
    this.purging.add(tenantId)
    try {
      for (const { id } of this.db.prepare('SELECT id FROM api WHERE tenant_id = ?').all(tenantId) as { id: number }[]) {
        await this.stopRebuild(id)
        // A sync started before the tenant was disabled finishes or fails first.
        while (this.syncing.has(id) || this.store.writing(id)) await new Promise(resolve => setTimeout(resolve, 200))
        await this.purgeRows(id)
        if (this.store.closed) return
        this.db.prepare('DELETE FROM api WHERE id = ?').run(id)
      }
      const sources = this.db.prepare('SELECT id FROM datasource WHERE tenant_id = ?').all(tenantId) as { id: number }[]
      transaction(this.db, () => {
        for (const table of ['api_key', 'connection', 'datasource', 'project', 'access_rule_set', 'access_rule_set_version', 'api_version', 'staff_member', 'staff_directory', 'directory_sync']) {
          this.db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId)
        }
        this.db.prepare('DELETE FROM tenant WHERE id = ?').run(tenantId)
      })
      for (const { id } of sources) this.sources.close(id)
    } catch (error) {
      // Tried again at the next start.
      if (this.db.isOpen) console.error(`Deleting tenant ${tenantId} failed:`, error)
    } finally {
      this.purging.delete(tenantId)
    }
  }

  /** Syncs, index builds, cleanups and deletions running now, for the monitor. */
  backgroundWork() {
    return {
      syncs: [...this.progress].map(([apiId, { logId, started, stats }]) => ({ apiId, logId, stage: stats.stage, rows: stats.rows,
        written: stats.written, elapsedMs: Math.round(performance.now() - started) })),
      ...this.store.activity(),
      apiRemovals: [...this.removing],
      tenantDeletions: [...this.purging],
    }
  }

  /** Stops background row work and the row readers; call after stopSchedules when shutting down. */
  async close() {
    for (const job of this.rebuilding.values()) job.cancelled = true
    await this.store.close()
  }

  /** After an upgrade or an interrupted sync: builds missing filter indexes and removes unused generations. */
  private prepareRows() {
    for (const { id, mode } of this.db.prepare('SELECT id, mode FROM api').all() as { id: number; mode: Mode }[]) {
      if (mode === 'MANUAL') {
        const api = this.load(id)
        if (this.store.missing(api, true).length) transaction(this.db, () => this.store.reindexInPlace(api))
      }
      // Builds a restart interrupted were left BUILDING; they are taken up again with those that failed.
      if (mode === 'SNAPSHOT') {
        this.db.prepare("UPDATE api_row_index SET status = 'FAILED', error = '服务重启，构建中断' WHERE api_id = ? AND status = 'BUILDING'").run(id)
        this.store.retire(this.load(id)) // datetime indexes built in another time zone, or before 2.7.0
        this.ensureIndex(id, true)
      }
      this.store.collect(id)
    }
  }

  /** Brings the cron job for one API in line with its stored configuration. */
  private schedule(id: number) {
    this.jobs.get(id)?.stop()
    this.jobs.delete(id)
    // A tenant that is not active has no scheduled syncs.
    const row = this.db.prepare(`SELECT api.* FROM api JOIN tenant ON tenant.id = api.tenant_id AND tenant.status = 'ACTIVE'
      WHERE api.id = ?`).get(id) as ApiRow | undefined
    if (!row || row.mode !== 'SNAPSHOT' || row.enabled !== 1 || !row.cron) return
    const version = row.version
    this.jobs.set(id, new Cron(row.cron, { timezone: row.cron_timezone || this.config.timezone, protect: true }, async () => {
      await this.runSync(id, version).catch(() => {}) // the failure is recorded on the API
    }))
  }

  // ---- snapshot ----

  /**
   * Replaces the snapshot with the current SQL result. A scheduled run passes the configuration
   * version it was created for and is dropped if the API has since changed or been disabled.
   * The new rows are written as a separate generation in short transactions and switched in at the end,
   * so calls keep reading the previous snapshot meanwhile and are never held up by a large write.
   */
  async sync(tenantId: number, id: number, scheduledVersion?: number): Promise<{ count: number }> {
    this.get(tenantId, id)
    this.assertPresent(id)
    return this.runSync(id, scheduledVersion)
  }

  private async runSync(id: number, scheduledVersion?: number): Promise<{ count: number }> {
    if (this.syncing.has(id)) throw conflict('该 API 正在同步，请稍后再试')
    this.syncing.add(id)
    let api: Api | undefined
    let currentLogId: number | undefined
    const started = performance.now()
    const stats = emptySyncStats()
    /** Adds the time since the previous mark to a stage's total. */
    let mark = started
    const spent = (stage: 'connectMs' | 'queryMs' | 'prepareMs' | 'indexMs' | 'switchMs') => {
      const now = performance.now()
      stats[stage] += now - mark
      mark = now
    }
    const finished = () => {
      stats.totalMs = performance.now() - started
      stats.rowsPerSecond = stats.totalMs > 0 ? Math.round(stats.rows / (stats.totalMs / 1000)) : null
      for (const key of ['connectMs', 'queryMs', 'prepareMs', 'writeMs', 'indexMs', 'waitMs', 'switchMs', 'totalMs'] as const) stats[key] = Math.round(stats[key])
      return stringify(stats as unknown as Json)
    }
    try {
      api = this.load(id)
      if (api.mode !== 'SNAPSHOT') throw bad('只有定时同步模式的 API 可以同步')
      if (scheduledVersion !== undefined && (api.version !== scheduledVersion || !api.enabled)) return { count: 0 }
      const logId = Number(this.db.prepare(`INSERT INTO sync_log (api_id, started_at, trigger, status)
        VALUES (?, ?, ?, 'RUNNING')`).run(id, now(), scheduledVersion === undefined ? 'MANUAL' : 'SCHEDULED').lastInsertRowid)
      // Keep the log id in scope for both completion and failure.
      currentLogId = logId
      this.progress.set(id, { logId, started, stats })
      const { source, pool } = this.sources.pool(api.datasourceId!)
      const timing = emptyTiming()
      stats.stage = 'connect'
      const query = runQuery(pool, positional(parseSql(api.sql!), () => 'text'), [], api, timing)
      const result = await query.finally(() => {
        if (timing.connected) stats.stage = 'query'
        stats.connectMs = timing.acquireMs
        stats.queryMs = timing.executeMs + timing.readMs
        stats.prepareMs = timing.convertMs
        mark = performance.now()
      })
      stats.rows = result.rows.length
      stats.stage = 'prepare'
      if (result.truncated) throw new HttpError(422, `同步结果超过最大行数 ${api.maxRows}，已保留上一次快照`)
      if (!result.rows.length && !api.allowEmpty) throw bad('同步结果为空，已保留上一次快照')
      const expected = api
      const rows = result.rows
      const keys: string[] = []
      const values: string[][] = expected.filters.map(() => [])
      for (let start = 0; start < rows.length; start += 1000) {
        const slice = rows.slice(start, start + 1000)
        for (const row of slice) keys.push(rowKey(row, expected.keyFields))
        spent('prepareMs')
        for (const row of slice) filterKeys(expected, row).forEach((value, index) => values[index].push(value))
        spent('indexMs')
        await pause()
        mark = performance.now()
      }
      const order = await sortedOrder(keys.length, (a, b) => compare(keys[a], keys[b]))
      for (let k = 1; k < order.length; k++) {
        if (keys[order[k]] === keys[order[k - 1]]) throw bad('同步结果中唯一键重复，已保留上一次快照')
      }
      spent('prepareMs')
      // An index rebuild for changed filters is superseded: this sync writes the index for the current filters.
      await this.stopRebuild(id)
      const previous = this.store.generation(id)
      const time = now()
      // Manual order, remark and row version carry over from the row with the same key in the current snapshot, but
      // only while the key fields are those the snapshot was keyed by: a key is a hash of the key values alone, so
      // after a change from cust_id to order_id, order_id = 100 would match the old record with cust_id = 100.
      const carryOver = expected.rowKeyFields === null || stringify(expected.rowKeyFields) === stringify(expected.keyFields)
      const insert = this.db.prepare(carryOver
        ? `INSERT INTO api_row (api_id, generation, row_key, data, position, sort, remark, version, updated_at)
          SELECT ?1, ?2, ?3, ?4, ?5, old.sort, coalesce(old.remark, ''), coalesce(old.version, 1), ?6
          FROM (SELECT 1) LEFT JOIN api_row old ON old.api_id = ?1 AND old.generation = ?7 AND old.row_key = ?3`
        : `INSERT INTO api_row (api_id, generation, row_key, data, position, sort, remark, version, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, NULL, '', 1, ?6)`)
      const remark = this.db.prepare('SELECT remark FROM api_row WHERE api_id = ? AND generation = ? AND row_key = ?')
      // Rows are written in key order (see RowStore.write).
      const generation = await this.store.write(expected, keys, values, () => {
        if (this.load(id).version !== expected.version) throw conflict('同步期间 API 配置已变更，快照未更新')
      }, (generation, start, end) => {
        for (let k = start; k < end; k++) {
          const index = order[k]
          const row = rows[index]
          if (carryOver && Object.hasOwn(row, REMARK_FIELD) && (remark.get(id, previous, keys[index]) as { remark: string } | undefined)?.remark) {
            throw bad(`数据字段 ${REMARK_FIELD} 与平台备注冲突，已保留上一次快照`)
          }
          insert.run(id, generation, keys[index], stringify(row), index, time, ...(carryOver ? [previous] : []))
        }
      }, stats)
      stats.stage = 'switch'
      mark = performance.now()
      try {
        transaction(this.db, () => {
          const current = this.load(id)
          if (current.version !== expected.version || (scheduledVersion !== undefined && !current.enabled)) {
            throw conflict('同步期间 API 配置已变更，快照未更新')
          }
          if (this.sources.load(source.id).version !== source.version) throw conflict('同步期间数据源配置已变更，快照未更新')
          this.store.switchTo(expected, generation, rows.length)
          spent('switchMs')
          stats.stage = 'done'
          const finishedAt = now()
          this.db.prepare("UPDATE api SET sync_at = ?, sync_status = 'SUCCESS', sync_count = ?, sync_error = NULL, row_key_fields = ? WHERE id = ?")
            .run(finishedAt, rows.length, stringify(expected.keyFields), id)
          this.db.prepare("UPDATE sync_log SET status = 'SUCCESS', finished_at = ?, row_count = ?, stats = ? WHERE id = ?")
            .run(finishedAt, rows.length, finished(), logId)
        })
      } finally {
        // The previous snapshot is removed in the background; its time is added to the record when that is done.
        this.store.finish(id, ms => {
          if (stats.stage !== 'done' || !this.db.isOpen) return
          stats.cleanupMs = Math.round(ms)
          try {
            this.db.prepare('UPDATE sync_log SET stats = ? WHERE id = ?').run(stringify(stats as unknown as Json), logId)
          } catch (error) {
            console.error(`Recording the cleanup time of API ${id} failed:`, error)
          }
        })
      }
      return { count: rows.length }
    } catch (error) {
      if (api?.mode === 'SNAPSHOT') {
        const message = error instanceof SourceError ? `${error.message}：${error.detail}` : (error as Error).message
        this.db.prepare("UPDATE api SET sync_status = 'FAILED', sync_error = ? WHERE id = ? AND version = ?").run(message, id, api.version)
        if (currentLogId !== undefined) {
          stats.failedStage = stats.stage === 'done' ? 'switch' : stats.stage
          this.db.prepare("UPDATE sync_log SET status = 'FAILED', finished_at = ?, error = ?, stats = ? WHERE id = ?")
            .run(now(), message, finished(), currentLogId)
        }
      }
      throw error
    } finally {
      this.syncing.delete(id)
      this.progress.delete(id)
      // A filter change during the sync left the index stale.
      this.ensureIndex(id)
    }
  }

  /**
   * Starts building, in the background, the filter indexes a snapshot's current generation lacks (and those whose
   * build failed, when retryFailed). Calls compare rows for those filters until their index is complete.
   */
  private ensureIndex(id: number, retryFailed = false) {
    if (this.syncing.has(id) || this.rebuilding.has(id) || this.removing.has(id) || this.store.closed || !this.db.isOpen) return
    const api = this.db.prepare('SELECT * FROM api WHERE id = ?').get(id) as ApiRow | undefined
    if (!api || api.mode !== 'SNAPSHOT') return
    const target: IndexedApi = { id, fields: JSON.parse(api.fields), filters: JSON.parse(api.filters) }
    const specs = this.store.missing(target, retryFailed)
    if (!specs.length) return
    const job = { cancelled: false, done: Promise.resolve() }
    this.rebuilding.set(id, job)
    job.done = this.store.buildIndexes(target, specs, () => job.cancelled).then(() => {
      this.rebuilding.delete(id)
      this.ensureIndex(id) // the filters may have changed again meanwhile
    }, error => {
      // A failed build is recorded on the index and tried again on request or at the next start.
      this.rebuilding.delete(id)
      // The filters changed under it: build what they are now. One cancelled for a sync or a deletion is left to those.
      if (error instanceof BuildCancelled && !job.cancelled) return this.ensureIndex(id)
      if (!(error instanceof HttpError) && this.db.isOpen) console.error(`Building the filter index of API ${id} failed:`, error)
    })
  }

  /** The state of a snapshot's or manual API's filter indexes. */
  indexState(tenantId: number, id: number): IndexState[] {
    const api = this.get(tenantId, id)
    if (api.mode !== 'SNAPSHOT' && api.mode !== 'MANUAL') throw bad('当前模式没有本地数据')
    return this.store.indexState(api)
  }

  /** Builds again the indexes that are missing or whose build failed. */
  rebuildIndexes(tenantId: number, id: number): IndexState[] {
    const api = this.get(tenantId, id)
    if (api.mode === 'MANUAL') {
      transaction(this.db, () => this.store.reindexInPlace(api))
    } else {
      if (api.mode !== 'SNAPSHOT') throw bad('当前模式没有本地数据')
      if (this.syncing.has(id)) throw conflict('该 API 正在同步，同步完成后索引随之更新')
      this.ensureIndex(id, true)
    }
    return this.store.indexState(api)
  }

  private async stopRebuild(id: number) {
    const job = this.rebuilding.get(id)
    if (!job) return
    job.cancelled = true
    await job.done
  }

  /** Remarks and manual order are copied into the generation a sync writes, so they cannot change meanwhile. */
  private assertIdle(id: number) {
    this.assertPresent(id)
    if (this.store.writing(id)) throw conflict('数据正在同步，请稍后再试')
  }

  // ---- stored rows ----

  async rows(tenantId: number, id: number, page: number, pageSize: number, search = '') {
    const api = this.get(tenantId, id)
    if (api.mode !== 'SNAPSHOT' && api.mode !== 'MANUAL') throw bad('当前模式没有本地数据')
    const query = search.trim()
    if (query.length > 200) throw bad('搜索内容不能超过 200 个字符')
    const { items, total, allTotal } = await this.store.list({ apiId: id, page, pageSize, search: query })
    return { items: items.map(item => ({ ...item, data: parse(item.data) })), total, allTotal, page, pageSize }
  }

  private normalizeManual(fields: Field[], input: JsonObject, rejectUnknown: boolean): Row {
    if (rejectUnknown) {
      const unknown = Object.keys(input).find(key => !fields.some(field => field.name === key))
      if (unknown) throw bad(`未定义的字段 ${unknown}`)
    }
    return Object.fromEntries(fields.map(field => {
      const value = convertOptional(own(input, field.name), field)
      if (field.required && (value === null || value === '')) throw bad(`请填写 ${field.name}`)
      return [field.name, value]
    }))
  }

  private manualApi(tenantId: number, id: number): Api {
    const api = this.get(tenantId, id)
    this.assertPresent(id)
    if (api.mode !== 'MANUAL') throw bad('只有手工维护模式的 API 可以编辑数据')
    return api
  }

  createRow(tenantId: number, id: number, input: JsonObject) {
    return transaction(this.db, () => {
      const api = this.manualApi(tenantId, id)
      const data = this.normalizeManual(api.fields, input, true)
      const key = randomUUID()
      const generation = this.store.generation(id)
      this.db.prepare(`INSERT INTO api_row (api_id, generation, row_key, data, position, updated_at)
        VALUES (?1, ?2, ?3, ?4, (SELECT coalesce(max(position), -1) + 1 FROM api_row WHERE api_id = ?1 AND generation = ?2), ?5)`)
        .run(id, generation, key, stringify(data), now())
      this.store.index(api, generation, key, data)
      return { key, version: 1, data }
    })
  }

  updateRow(tenantId: number, id: number, key: string, version: number, input: JsonObject) {
    return transaction(this.db, () => {
      const api = this.manualApi(tenantId, id)
      const data = this.normalizeManual(api.fields, input, true)
      const generation = this.store.generation(id)
      const changed = this.db.prepare(`UPDATE api_row SET data = ?, version = version + 1, updated_at = ?
        WHERE api_id = ? AND generation = ? AND row_key = ? AND version = ?`).run(stringify(data), now(), id, generation, key, version)
      if (changed.changes === 0) this.rowConflict(id, key)
      this.store.unindex(api, generation, key)
      this.store.index(api, generation, key, data)
      return { key, version: version + 1, data }
    })
  }

  deleteRow(tenantId: number, id: number, key: string, version: number) {
    transaction(this.db, () => {
      const api = this.manualApi(tenantId, id)
      const generation = this.store.generation(id)
      if (this.db.prepare('DELETE FROM api_row WHERE api_id = ? AND generation = ? AND row_key = ? AND version = ?')
        .run(id, generation, key, version).changes === 0) {
        this.rowConflict(id, key)
      }
      this.store.unindex(api, generation, key)
    })
  }

  private rowConflict(id: number, key: string): never {
    if (!this.db.prepare('SELECT 1 FROM api_row WHERE api_id = ? AND generation = ? AND row_key = ?')
      .get(id, this.store.generation(id), key)) throw notFound('记录不存在')
    throw conflict('记录已被修改，请刷新后再操作')
  }

  updateRemark(tenantId: number, id: number, key: string, version: number, remark: unknown) {
    const api = this.get(tenantId, id)
    if (api.mode !== 'SNAPSHOT' && api.mode !== 'MANUAL') throw bad('当前模式没有本地数据')
    if (typeof remark !== 'string' || remark.length > 2000) throw bad('备注必须是 2000 个字符以内的文本')
    this.assertIdle(id)
    const value = remark.trim()
    const generation = this.store.generation(id)
    const existing = this.db.prepare('SELECT data FROM api_row WHERE api_id = ? AND generation = ? AND row_key = ?')
      .get(id, generation, key) as { data: string } | undefined
    if (!existing) throw notFound('记录不存在')
    if (value && Object.hasOwn(parse(existing.data) as Row, REMARK_FIELD)) throw bad(`数据字段 ${REMARK_FIELD} 与平台备注冲突`)
    const changed = this.db.prepare(`UPDATE api_row SET remark = ?, version = version + 1, updated_at = ?
      WHERE api_id = ? AND generation = ? AND row_key = ? AND version = ?`).run(value, now(), id, generation, key, version)
    if (changed.changes === 0) this.rowConflict(id, key)
    return { key, version: version + 1, remark: value }
  }

  /** Moves one snapshot row to a 1-based position; every row then keeps an explicit order. */
  async moveRow(tenantId: number, id: number, key: string, position: number) {
    if (this.get(tenantId, id).mode !== 'SNAPSHOT') throw bad('只有定时同步模式的数据可以排序')
    this.assertIdle(id)
    await this.store.move(id, key, position)
  }

  async resetSort(tenantId: number, id: number) {
    if (this.get(tenantId, id).mode !== 'SNAPSHOT') throw bad('只有定时同步模式的数据可以排序')
    this.assertIdle(id)
    await this.store.resetOrder(id)
  }

  /**
   * The step after identity verification, the same for calls and the editor's tests: staff authorization, and for
   * realtime SQL that uses :_staff_ parameters, the caller's directory fields added to the identity, both from one
   * lookup of the caller in the tenant's directory. A policy that uses a shared rule set is decided by the set's rules
   * as they are now. Returns the identity the query uses.
   */
  caller(api: Pick<Api, 'tenantId' | 'mode' | 'auth' | 'sql' | 'params' | 'accessPolicy'>, identity: QueryIdentity | undefined, version: number | null,
         diagnostic?: (decision: AccessDecision) => void): QueryIdentity | undefined {
    if (api.auth !== 'EXTERNAL') return identity
    const fields = api.mode === 'REALTIME' ? staffFieldsUsed(parseSql(api.sql!).names, api.params) : []
    const { policy, ruleSet } = this.ruleSets.resolve(api.tenantId, api.accessPolicy)
    const report = diagnostic && ruleSet ? (decision: AccessDecision) => diagnostic({ ...decision, ruleSet }) : diagnostic
    const values = this.directory.authorize(api.tenantId, policy, identity, version, report, fields)
    return fields.length ? { ...identity, ...Object.fromEntries(fields.map(field => [STAFF_PARAM_PREFIX + field, values[field]])) } : identity
  }

  /** A shared identity service can expose many fields; each API requires only what it uses. */
  identityConfig(api: Pick<Api, 'mode' | 'sql' | 'xingchen' | 'externalAuth'> & { accessPolicy?: AccessPolicy }): ExternalAuthConfig | null {
    if (!api.externalAuth) return null
    const names = api.mode === 'REALTIME' ? parseSql(api.sql!).names
      : api.mode === 'XINGCHEN' ? [api.xingchen?.staffCodeBinding] : []
    // The staff number is needed to find the caller in the directory, even when the SQL itself does not use it.
    if (api.accessPolicy?.enabled || names.some(name => name?.startsWith(STAFF_PARAM_PREFIX))) names.push(api.accessPolicy?.staffBinding)
    return { ...api.externalAuth, bindings: api.externalAuth.bindings.filter(binding => names.includes(binding.name)) }
  }

  // ---- open queries ----

  async query(api: Api, input: JsonObject, identity?: QueryIdentity, call: CallOptions = {}): Promise<Row[]> {
    if (api.mode === 'XINGCHEN' || api.mode === 'SQL') throw bad('该模式不按参数查询')
    if (api.auth === 'EXTERNAL' && !identity) throw forbidden('缺少已验证的身份')
    return api.mode === 'REALTIME' ? this.realtime(api, input, { identity, call }) : storedRows(await this.queryStored(api, input, identity))
  }

  async queryPage(api: Api, input: JsonObject, page: number, pageSize: number, identity?: QueryIdentity, call: CallOptions = {}): Promise<PageResult> {
    if (api.mode === 'XINGCHEN' || api.mode === 'SQL') throw bad('该模式不按参数查询')
    if (api.auth === 'EXTERNAL' && !identity) throw forbidden('缺少已验证的身份')
    if (api.mode !== 'REALTIME') {
      const result = await this.queryStored(api, input, identity, page, pageSize)
      return { rows: storedRows(result), total: result.total!, page, pageSize }
    }
    const { sql, values, pool, source } = this.realtimeStatement(api, input, identity)
    const sourceSql = `(${sql}) AS databridge_source`
    // One snapshot for both, so the total matches the page even while the source changes.
    const [count, result] = await this.flight(api, call, { sql, values, page, pageSize, identity, source: [source.id, source.version] },
      signal => runStatements(pool, [
        { text: `SELECT count(*)::text AS total FROM ${sourceSql}`, values, maxRows: 1 },
        { text: `SELECT * FROM ${sourceSql} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, values, maxRows: pageSize },
      ], api.timeoutSeconds, call.timing, signal)).catch(error => blameParameter(error, api.params, input))
    const total = Number(count.rows[0].total)
    if (!Number.isSafeInteger(total)) throw new HttpError(422, '结果总数过大，无法分页')
    return { rows: result.rows, total, page, pageSize }
  }

  /** Runs the API's SQL with request parameters; used by open calls and by the editor's test button. */
  async realtime(api: Pick<Api, 'auth' | 'externalAuth' | 'datasourceId' | 'sql' | 'params' | 'timeoutSeconds' | 'maxRows'> & Partial<Pick<Api, 'id' | 'tenantId' | 'version' | 'coalesce'>>,
                 input: JsonObject, options: { truncate?: boolean; identity?: QueryIdentity; call?: CallOptions } = {}): Promise<Row[]> {
    const call = options.call ?? {}
    const { sql, values, pool, source } = this.realtimeStatement(api, input, options.identity)
    const result = await this.flight(api, call, { sql, values, identity: options.identity, source: [source.id, source.version] },
      signal => runQuery(pool, sql, values, api, call.timing, signal)).catch(error => blameParameter(error, api.params, input))
    if (result.truncated && !options.truncate) throw new HttpError(422, `查询结果超过最大行数 ${api.maxRows}`)
    return result.rows
  }

  /**
   * Runs a realtime query of an open call (in the tenant's slot), or with coalescing on waits for an identical call
   * already running. Calls without a request ID (the editor's tests) run on their own and are not counted.
   */
  private flight<T>(api: Partial<Pick<Api, 'id' | 'tenantId' | 'version' | 'coalesce' | 'timeoutSeconds'>>, call: CallOptions,
                    parts: { sql: string; values: (string | null)[]; identity?: QueryIdentity; source: number[]; page?: number; pageSize?: number },
                    work: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    const run = async (signal?: AbortSignal) => {
      const release = call.slot ? call.slot() : () => {}
      if (!release) throw new HttpError(503, '服务繁忙，请稍后再试')
      try { return await work(signal) } finally { release() }
    }
    if (!call.requestId || api.id === undefined) return run(call.signal)
    const key = Flights.key({ tenant: api.tenantId, api: api.id, version: api.version, source: parts.source, sql: parts.sql, values: parts.values,
      page: parts.page, pageSize: parts.pageSize, identity: (parts.identity ?? null) as Json })
    // Each statement of a call may take the whole timeout; a page runs two (count and rows).
    const waitMs = ((api.timeoutSeconds ?? 10) * (parts.page === undefined ? 1 : 2) + 5) * 1000
    return this.flights.run(api.id, key, call.requestId, api.coalesce === true, waitMs, run, call.joined, call.signal)
  }

  private realtimeStatement(api: Pick<Api, 'auth' | 'externalAuth' | 'datasourceId' | 'sql' | 'params'>, input: JsonObject, identity?: QueryIdentity) {
    const authBindings = api.auth === 'EXTERNAL' ? api.externalAuth?.bindings ?? [] : []
    if (api.auth === 'EXTERNAL') {
      if (!identity) throw forbidden('缺少已验证的身份')
      if (Object.keys(input).some(name => name.startsWith(AUTH_PARAM_PREFIX))) throw bad('身份参数由外部验证提供，不能通过请求传入')
      if (Object.keys(input).some(name => name.startsWith(STAFF_PARAM_PREFIX))) throw bad('人员目录参数由人员目录提供，不能通过请求传入')
    }
    const unknown = Object.keys(input).find(key => !api.params.some(param => param.name === key))
    if (unknown) throw bad(`未定义的参数 ${unknown}`)
    const parsed = parseSql(api.sql!)
    const staffParam = (name: string) => api.auth === 'EXTERNAL' && name.startsWith(STAFF_PARAM_PREFIX) && !api.params.some(param => param.name === name)
    const values = parsed.names.map(name => {
      if (authBindings.some(binding => binding.name === name)) {
        if (!identity || !Object.hasOwn(identity, name) || identity[name] === null) throw forbidden('缺少必要身份参数')
        return toPg(identity[name])
      }
      // Added by caller(); an empty field is passed as null, which matches nothing in a comparison.
      if (staffParam(name)) {
        if (!identity || !Object.hasOwn(identity, name)) throw new HttpError(503, `缺少人员目录参数 :${name}`)
        return identity[name] as string | null
      }
      const param = api.params.find(p => p.name === name)!
      const value = convertOptional(own(input, name), param)
      if (param.required && (value === null || value === '')) throw bad(`缺少参数 ${name}`)
      return toPg(value)
    })
    const sql = positional(parsed, name => {
      if (staffParam(name)) return 'text'
      const type = PG_TYPES[[...api.params, ...authBindings].find(p => p.name === name)!.type]
      // Datetimes with an offset arrive in UTC ("Z"); a plain timestamp cast would drop the zone,
      // so read them as timestamptz and convert to the session's local time.
      const value = values[parsed.names.indexOf(name)]
      return type === 'timestamp' && value?.endsWith('Z') ? 'timestamptz::timestamp' : type
    })
    const { pool, source } = this.sources.pool(api.datasourceId!)
    return { sql, values, pool, source }
  }

  /**
   * Equality filters over stored rows, compared by field type ("1.50" matches 1.5; null matches null).
   * The row worker answers from the filter index and returns serialised rows, so open calls send them as stored.
   */
  async queryStored(api: Api, input: JsonObject, verified?: QueryIdentity, page?: number, pageSize?: number): Promise<OpenResult> {
    if (api.mode !== 'SNAPSHOT' && api.mode !== 'MANUAL') throw bad('当前模式没有本地数据')
    if (api.auth === 'EXTERNAL' && !verified) throw forbidden('缺少已验证的身份')
    const filters: RowFilter[] = Object.keys(input).map(name => {
      const field = api.fields.find(f => f.name === name)
      if (!field || !api.filters.includes(name)) throw bad(`不支持按 ${name} 过滤`)
      const value = convertOptional(own(input, name), field)
      return { name, field, key: value === null ? NULL_KEY : keyOf(value, field) }
    })
    return this.store.open({ apiId: api.id, filters, maxRows: api.maxRows, page, pageSize })
  }
}
