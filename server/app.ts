import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { getConnInfo } from '@hono/node-server/conninfo'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Api, Apis, CallOptions, Row } from './apis.ts'
import { userAgentAllowed } from './apis.ts'
import { Exports, type ExportOwner } from './exports.ts'
import type { Auth } from './auth.ts'
import { Audit, type AuditResource } from './audit.ts'
import type { Config } from './config.ts'
import { now, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError, notFound, unauthorized } from './errors.ts'
import { body, cursor, id, integer, list, paging } from './input.ts'
import { isObject, parse, stringify, stringifyForBrowser, type Json, type JsonObject } from './json.ts'
import type { Logs, LogView } from './logs.ts'
import { CONNECTION_FAILED, emptyTiming, SourceError, SqlError, type SqlResult } from './query.ts'
import { emptySqlTrace, SqlRunner } from './sql-api.ts'
import type { QueryIdentity } from './external-auth.ts'
import type { Sources } from './sources.ts'
import { ExternalAuth, TEST_CREDENTIAL_HEADER, validateExternalAuth } from './external-auth.ts'
import { logTraceFor, MEMBER_OUTCOME, outcomeOnly, type ExternalAuthTrace } from './auth-diagnostics.ts'
import { Xingchen } from './xingchen.ts'
import { DataSkill } from './dataskill.ts'
import { callDiagnostics, dataPreview, withoutStatement, type CallRequestTrace, type QueryCallTiming } from './request-diagnostics.ts'
import { pause } from './row-store.ts'
import type { OpenResult } from './row-worker.ts'
import { validatePolicy, validateRules, type AccessDecision } from './access.ts'
import type { AccessRuleSet } from './access-rules.ts'
import { DEFAULT_TENANT, type Scope } from './tenants.ts'
import { loggedSql } from './sql.ts'
import { TenantSlots } from './slots.ts'
import { agentCreateInput, agentRestoreInput, agentSummary, agentUpdateInput, agentView, assertDeletable, assertEditable, changesOf, ConfirmError, directoryOptions,
  impactOf, known, moved, unmatchedWarnings, warningsOf, AGENT_MODES, type ApiImpact } from './agent-api.ts'
import { AgentSettings, TELE_TOKEN_HEADER, type AgentVerifier } from './agent-settings.ts'
import type { ChangeActor } from './api-versions.ts'
import { openApi } from './openapi.ts'
import { Tours } from './tours.ts'
import { LogMaintenance, LogSettings } from './retention.ts'
import type { Checkpointer } from './checkpoint.ts'
import { Monitor } from './monitor.ts'
import { Backups } from './backups.ts'

type Env = { Variables: { requestId: string; user: string; staffNo: string | undefined; agentVerifier: AgentVerifier; scope: Scope | undefined; externalAuthTrace: ExternalAuthTrace | undefined;
  authorization: AccessDecision | undefined; audit: { action: string; target: string | null } | null | undefined;
  callDiagnostic: ReturnType<typeof callDiagnostics> | undefined; completeCall: ((response: Response) => void) | undefined } }
type Ctx = Context<Env>

export interface Services {
  config: Config; db: Db; auth: Auth; sources: Sources; apis: Apis; logs: Logs; audit?: Audit; exports?: Exports
  logSettings?: LogSettings; maintenance?: LogMaintenance; checkpointer?: Checkpointer; monitor?: Monitor; backups?: Backups
}

const COOKIE = 'databridge_session'
/** Names the tenant an /admin request acts in by its code; without it, the default tenant. Open calls never need it. */
export const TENANT_HEADER = 'X-DataBridge-Tenant'
/** Admin routes outside any tenant. */
const PLATFORM_ROUTE = /^\/admin\/(password|users|tenants|exports|sql-settings|agent-settings|log-settings|monitor|backups)(\/|$)/

function send(c: Ctx, data: unknown, status = 200, forBrowser = false) {
  const text = forBrowser ? stringifyForBrowser(data) : stringify(data)
  c.get('callDiagnostic')?.captureResponseBody(text)
  return c.body(text, status as 200, { 'Content-Type': 'application/json; charset=utf-8' })
}

/**
 * A successful open call, {code, message, data, meta}, from the data array's JSON chunks (rows separated by commas).
 * The call log keeps a preview made from the first rows only.
 */
function sendRows(c: Ctx, chunks: Uint8Array[], preview: Json[], meta: JsonObject) {
  const body = Buffer.concat([Buffer.from('{"code":0,"message":"success","data":['), ...chunks, Buffer.from(`],"meta":${stringify(meta)}}`)])
  c.get('callDiagnostic')?.captureResponsePreview(dataPreview(preview, meta), body.length)
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8' })
}

/** Serialises query rows in slices, so that a large result does not hold up other requests. */
async function rowChunks(rows: Json[]): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for (let start = 0; start < rows.length; start += 5000) {
    if (start) await pause()
    chunks.push(Buffer.from((start ? ',' : '') + stringify(rows.slice(start, start + 5000)).slice(1, -1)))
  }
  return chunks
}

/**
 * A successful SQL API call, {code, message, data: {columns, rows}, meta}; rows are arrays, so repeated column names
 * survive. The call log keeps how the statement ran but not the rows: they can come from an account that sees more
 * than the tenant members who read the log.
 */
async function sendSql(c: Ctx, result: SqlResult & { queuedMs: number }, executionMs: number) {
  const meta = { count: result.rows.length, truncated: result.truncated, truncated_by: result.truncatedBy, source: 'SQL', elapsed_ms: executionMs,
    queued_ms: result.queuedMs, request_id: c.get('requestId') }
  const body = Buffer.concat([Buffer.from(`{"code":0,"message":"success","data":{"columns":${stringify(result.columns)},"rows":[`),
    ...await rowChunks(result.rows), Buffer.from(`]},"meta":${stringify(meta)}}`)])
  c.get('callDiagnostic')?.omitResponseBody('自助 SQL 不记录结果数据，列名和行数见「SQL」', body.length)
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8' })
}

/** The caller of an SQL API: the staff number its access policy was decided by. */
function staffOf(api: Pick<Api, 'accessPolicy'>, identity: QueryIdentity | undefined): string {
  const value = identity?.[api.accessPolicy.staffBinding]
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(502, '身份服务未提供有效工号')
  return value
}

async function readJson(c: Ctx): Promise<JsonObject> {
  const raw = await c.req.text()
  if (!raw.trim()) return {}
  let value: Json
  try {
    value = parse(raw)
  } catch {
    throw bad('请求体不是有效的 JSON')
  }
  return body(value)
}

/** What a tenant member sees of a data source that cannot be reached: not its address or account. */
const HIDDEN_CONNECTION_ERROR = `${CONNECTION_FAILED}，请联系租户管理员检查数据源`
/** A stored message (a sync's) as a tenant member may see it. */
const memberMessage = (message: string | null) => message?.startsWith(`${CONNECTION_FAILED}：`) ? HIDDEN_CONNECTION_ERROR : message

/** Data-source errors with PostgreSQL's message, for the administration pages; open calls never carry it. */
function withDetail(error: unknown, member = false): never {
  if (member && error instanceof SourceError && error.message === CONNECTION_FAILED) throw new HttpError(error.status, HIDDEN_CONNECTION_ERROR)
  if (error instanceof SourceError) throw new HttpError(error.status, `${error.message}：${error.detail}`)
  throw error
}

export function createApp({ config, db, auth, sources, apis, logs, audit = new Audit(db), exports = new Exports(config), ...services }: Services) {
  const logSettings = services.logSettings ?? new LogSettings(db)
  logSettings.ensure(config)
  const maintenance = services.maintenance ?? new LogMaintenance(db, logSettings)
  const checkpointer = services.checkpointer
  const backups = services.backups ?? new Backups(db, config)
  const monitor = services.monitor ?? new Monitor(db, config.dbFile, { apis, sources, maintenance, exports, checkpointer, backups })
  const app = new Hono<Env>()
  const tenants = apis.tenants
  // Each tenant has its own share of realtime queries, identity verifications and Xingchen forwards: its own limit,
  // else MAX_CONCURRENT_QUERIES. A tenant whose database or upstream is slow cannot turn other tenants' calls away.
  const tenantLimit = (tenantId: number) => tenants.queryLimit(tenantId) ?? config.maxConcurrentQueries
  const externalAuth = new ExternalAuth(tenantLimit)
  const dataskill = new DataSkill(config, apis.connections, externalAuth, apis.directory)
  const xingchen = new Xingchen(tenantLimit)
  const queries = new TenantSlots(tenantLimit)
  const sql = new SqlRunner(db, sources)
  const tours = new Tours(db)
  const agentSettings = new AgentSettings(db, apis.connections)
  // Verifying agents' owners takes no tenant's share: which tenant a call is for is known only afterwards.
  const agentAuth = new ExternalAuth(config.maxConcurrentQueries)

  const isHttps = (c: Ctx) => config.secureCookies === 'auto'
    ? config.trustProxy > 0 && c.req.header('X-Forwarded-Proto') === 'https'
    : config.secureCookies
  const clientAddress = (c: Ctx) => {
    if (config.trustProxy > 0) {
      // Each proxy appends the address it saw, so only the last trustProxy entries are trustworthy;
      // anything further left was written by the caller.
      const hops = (c.req.header('X-Forwarded-For') ?? '').split(',').map(entry => entry.trim())
      return hops[Math.max(0, hops.length - config.trustProxy)] || 'unknown'
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }
  const admin = (c: Ctx, data: unknown, status = 200) => send(c, data, status, true)

  // ---- operation records ----

  const failure = (error: unknown) => error instanceof HttpError ? error.message : '服务器内部错误'
  const record = (c: Ctx, username: string, action: string, target: string | null, status: number, error: string | null) => audit.write({
    tenantId: c.get('scope')?.tenantId ?? null, at: now(), username, action, target, method: c.req.method, path: c.req.path, status, ok: error === null, error,
    client: clientAddress(c), requestId: c.get('requestId'), channel: c.get('staffNo') ? 'AGENT' : 'WEB', staffNo: c.get('staffNo') ?? null,
  })
  const actor = (c: Ctx): ChangeActor => ({ username: c.get('user'), channel: c.get('staffNo') ? 'AGENT' : 'WEB' })
  /** Names the operation of an admin route for the operation record; the /admin middleware writes it. */
  const audited = (action: string, resource?: AuditResource): MiddlewareHandler<Env> => async (c, next) => {
    const params = c.req.param() as Record<string, string | undefined>
    const tenantId = c.get('scope')?.tenantId ?? null
    const note = { action, target: resource ? audit.describe(resource, tenantId, params.id ?? params.username, params.key) : null }
    c.set('audit', note)
    await next()
    if (resource && note.target === null && (c.res.status === 201 || c.res.status === 202)) {
      const created = await c.res.clone().json().catch(() => null) as { id?: number | string; username?: string } | null
      const key = created?.id ?? created?.username
      if (key !== undefined) note.target = audit.describe(resource, tenantId, String(key))
    }
  }

  app.use(async (c, next) => {
    c.set('requestId', randomUUID())
    await next()
    const headers = c.res.headers
    headers.set('X-Request-ID', c.get('requestId'))
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('X-Frame-Options', 'DENY')
    headers.set('Referrer-Policy', 'no-referrer')
    if (isHttps(c)) headers.set('Strict-Transport-Security', 'max-age=31536000')
    if (headers.get('Content-Type')?.startsWith('text/html')) {
      headers.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'")
    }
    c.get('completeCall')?.(c.res)
  })

  const tooLarge = (c: Ctx) => send(c, { code: 41301, message: '请求体过大', request_id: c.get('requestId') }, 413)
  app.use(bodyLimit({ maxSize: 2 * 1024 * 1024, onError: tooLarge }))

  app.onError((error, c) => {
    const requestId = c.get('requestId')
    // Only authenticated administration tests receive verifier diagnostics.
    const externalAuthTrace = c.req.path.startsWith('/admin/') && c.get('user') ? c.get('externalAuthTrace') : undefined
    const authorization = c.req.path.startsWith('/admin/') && c.get('user') ? c.get('authorization') : undefined
    if (error instanceof HttpError) {
      const response = send(c, { code: error.code, message: error.message, request_id: requestId, ...(error instanceof SqlError ? { error: error.error } : {}),
        ...(error instanceof ConfirmError ? { confirm: error.confirm, impact: error.impact as unknown as JsonObject } : {}),
        ...(externalAuthTrace ? { externalAuthTrace } : {}), ...(authorization ? { authorization } : {}) }, error.status, !!externalAuthTrace)
      // PostgreSQL's message, DETAIL and HINT can quote the data, and every tenant member reads the call log: the stored
      // preview keeps where and why it failed; tenant administrators find the message next to the statement.
      if (error instanceof SqlError) {
        c.get('callDiagnostic')?.captureResponseBody(stringify({ code: error.code, message: error.message, request_id: requestId,
          error: { sqlstate: error.error.sqlstate, position: error.error.position } }))
      }
      return response
    }
    console.error(`request ${requestId} failed:`, error)
    return send(c, { code: 50001, message: '服务器内部错误', request_id: requestId,
      ...(externalAuthTrace ? { externalAuthTrace } : {}) }, 500, !!externalAuthTrace)
  })

  app.get('/healthz', c => {
    db.prepare('SELECT 1').get()
    return c.json({ ok: true })
  })

  // ---- session ----

  const requireCsrfHeader = (c: Ctx) => {
    if (c.req.method !== 'GET' && c.req.header('X-Requested-With') !== 'DataBridge') throw forbidden('缺少请求头 X-Requested-With')
  }

  app.get('/auth/session', c => {
    const username = auth.session(getCookie(c, COOKIE))
    return admin(c, username ? tenants.account(username) : { username: null })
  })

  // Parsed before the password check and its throttling, so anyone could send it: a large body would hold up every request.
  app.post('/auth/login', bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }), async c => {
    requireCsrfHeader(c)
    const input = await readJson(c)
    const username = typeof input.username === 'string' ? input.username : ''
    const password = typeof input.password === 'string' ? input.password : ''
    const token = await auth.login(username, password, clientAddress(c)).catch(error => {
      // Throttled attempts never reach the password check and are not recorded, so they cannot flood the records.
      if (!(error instanceof HttpError && error.status === 429)) record(c, username || '（未填写）', '登录', null, error.status ?? 500, failure(error))
      throw error
    })
    record(c, username, '登录', null, 200, null)
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Strict', path: '/', secure: isHttps(c) })
    return admin(c, tenants.account(username))
  })

  app.post('/auth/logout', c => {
    requireCsrfHeader(c)
    const user = auth.session(getCookie(c, COOKIE))
    auth.logout(getCookie(c, COOKIE))
    if (user) record(c, user, '退出登录', null, 204, null)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.body(null, 204)
  })

  app.use('/admin/*', async (c, next) => {
    const user = auth.session(getCookie(c, COOKIE))
    if (!user) throw unauthorized()
    requireCsrfHeader(c)
    c.set('user', user)
    if (!PLATFORM_ROUTE.test(c.req.path)) {
      // Membership is read on every request, so removing a member takes effect at once.
      // Download links cannot send headers, so a GET may name the tenant in the query instead.
      const code = c.req.header(TENANT_HEADER) || (c.req.method === 'GET' ? c.req.query('tenant') : undefined) || 'default'
      const scope = tenants.resolve(user, code)
      if (!scope) throw notFound('租户不存在或没有访问权限')
      if (scope.status !== 'ACTIVE' && c.req.method !== 'GET') throw forbidden('租户已停用，只能查看')
      c.set('scope', scope)
    }
    c.header('Cache-Control', 'no-store')
    await next()
    // Every change is recorded; reads only when the route asks for it (downloads).
    // null: a change the route keeps out of the record, such as how far someone got in a tour.
    const audit = c.get('audit')
    const note = audit === null ? undefined : audit ?? (c.req.method === 'GET' ? undefined : { action: `${c.req.method} ${c.req.path}`, target: null })
    if (note) record(c, user, note.action, note.target, c.res.status, c.error ? failure(c.error) : c.res.ok ? null : `HTTP ${c.res.status}`)
  })

  /** The tenant a tenant route acts in; the /admin middleware has resolved it. */
  const tenantOf = (c: Ctx): number => {
    const scope = c.get('scope')
    if (!scope) throw notFound('租户不存在或没有访问权限')
    return scope.tenantId
  }
  const tenantAdmin: MiddlewareHandler<Env> = async (c, next) => {
    if (c.get('scope')?.role !== 'ADMIN') throw forbidden('需要租户管理员权限')
    await next()
  }
  const platformAdmin: MiddlewareHandler<Env> = async (c, next) => {
    if (!tenants.isPlatformAdmin(c.get('user'))) throw forbidden('需要平台管理员权限')
    await next()
  }
  /** An SQL API opens a database account to its callers; only tenant administrators configure and test one. */
  const sqlApiAdmin = (c: Ctx, ...modes: unknown[]) => {
    if (modes.includes('SQL') && c.get('scope')?.role !== 'ADMIN') throw forbidden('自助 SQL 接口只有租户管理员可以配置和测试')
  }
  const isMember = (c: Ctx) => c.get('scope')!.role !== 'ADMIN'
  /** Administrators change every API of the tenant, members those they own; SQL APIs are for administrators only. */
  const mayChange = (c: Ctx, api: Api) => !isMember(c) || api.mode !== 'SQL' && api.owners.includes(c.get('user'))
  const assertMayChange = (c: Ctx, api: Api) => {
    sqlApiAdmin(c, api.mode)
    if (mayChange(c, api)) return
    throw forbidden(api.owners.length ? `接口「${api.name}」由 ${api.owners.join('、')} 负责，你只能查看；需要修改请联系负责人或租户管理员`
      : `接口「${api.name}」还没有负责人，你只能查看；请联系租户管理员修改或指定负责人`)
  }
  /** An API as the user may see it: members get no connection settings, which hold verifier secrets and addresses. */
  /** Another tenant's shared connection is hidden from everyone but platform administrators. */
  const apiView = (c: Ctx, api: Api) => {
    const scope = c.get('scope')!
    const foreign = (id: number | null) => id !== null && !scope.platformAdmin && apis.connections.owner(id) !== scope.tenantId
    const member = isMember(c)
    return { ...api, editable: mayChange(c, api), syncError: member ? memberMessage(api.syncError) : api.syncError, externalAuth: member || foreign(api.authConnectionId) ? null : api.externalAuth,
      xingchen: api.xingchen && (member || foreign(api.xingchenConnectionId) ? { ...api.xingchen, baseUrl: '' } : api.xingchen) }
  }
  /** Who changes something that may be shared with every tenant (connections, the staff directory and its data source). */
  const sharingActor = (c: Ctx) => ({ platformAdmin: c.get('scope')!.platformAdmin })
  /** Whether a test's identity service belongs to another tenant and its details must stay hidden; platform administrators see them. */
  const sharedFrom = (c: Ctx, owner: number | undefined) => owner !== c.get('scope')!.tenantId && !c.get('scope')!.platformAdmin
  /**
   * An identity service's diagnostics as the user may see them. Tenant members may use the tenant's connections but
   * not see them, so they get the outcome and timing only; another tenant's shared service is hidden as before.
   * Applied when reading, so logs written before this rule are covered too.
   */
  const visibleAuthTrace = (c: Ctx, trace: ExternalAuthTrace, owner: number | undefined): ExternalAuthTrace => sharedFrom(c, owner)
    ? outcomeOnly(trace) : c.get('scope')!.role === 'ADMIN' ? trace : outcomeOnly(trace, MEMBER_OUTCOME)
  /** The staff number of an agent's owner; the token comes without the prefix the identity service's callers use. */
  const identifyAgent = async ({ config, binding }: AgentVerifier, token: string | undefined, diagnostic?: (trace: ExternalAuthTrace) => void) => {
    if (!token) throw unauthorized('缺少身份凭证')
    const identity = await agentAuth.verify({ ...config, bindings: [binding] }, config.inputPrefix + token, diagnostic)
    const staffNo = identity[binding.name]
    if (typeof staffNo !== 'string' || !staffNo.trim()) throw new HttpError(502, '身份服务未提供有效工号')
    return staffNo.trim()
  }
  app.post('/admin/password', audited('修改密码'), async c => {
    const input = await readJson(c)
    await auth.changePassword(c.get('user'), input.currentPassword, input.newPassword)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.body(null, 204)
  })

  // ---- platform: accounts, tenants and complete exports ----

  // Each account's name in the default tenant's staff directory, to check the staff number by; an account without a number
  // gets one suggested when its username is a number of that directory. Someone has to confirm it.
  app.get('/admin/users', platformAdmin, c => {
    const users = auth.listUsers()
    const taken = new Set(users.map(user => user.staffNo))
    return admin(c, users.map(user => {
      const suggested = user.staffNo === null && !taken.has(user.username) ? apis.directory.nameOf(DEFAULT_TENANT, user.username) : null
      return { ...user, staffName: user.staffNo === null ? null : apis.directory.nameOf(DEFAULT_TENANT, user.staffNo),
        suggestedStaff: suggested === null ? null : { staffNo: user.username, name: suggested } }
    }))
  })
  app.post('/admin/users', audited('新增用户', 'user'), platformAdmin, async c => admin(c, await auth.createUser(await readJson(c)), 201))
  app.put('/admin/users/:username/password', audited('重置用户密码', 'user'), platformAdmin, async c => {
    await auth.resetPassword(c.get('user'), c.req.param('username'), (await readJson(c)).password)
    return c.body(null, 204)
  })
  app.put('/admin/users/:username/platform-admin', audited('修改平台管理员', 'user'), platformAdmin,
    async c => admin(c, auth.setPlatformAdmin(c.get('user'), c.req.param('username'), await readJson(c))))
  // The staff number lets its owner's agents act as the account, so the operation record says which one it was.
  app.put('/admin/users/:username/staff-no', audited('修改统一工号', 'user'), platformAdmin, async c => {
    const user = auth.setStaffNo(c.req.param('username'), await readJson(c))
    c.get('audit')!.target += user.staffNo === null ? ' · 清空' : ` · ${user.staffNo}`
    return admin(c, user)
  })
  app.delete('/admin/users/:username', audited('删除用户', 'user'), platformAdmin, c => {
    auth.deleteUser(c.get('user'), c.req.param('username'))
    return c.body(null, 204)
  })

  app.get('/admin/tenants', platformAdmin, c => admin(c, tenants.list()))
  app.post('/admin/tenants', audited('新建租户', 'tenant'), platformAdmin, async c => {
    const input = await readJson(c)
    // newAdmin creates the tenant administrator's account in the same step.
    const newAdmin = input.newAdmin == null ? undefined : await auth.prepareUser({ ...body(input.newAdmin), platformAdmin: false })
    const tenant = tenants.create(input, newAdmin)
    // One request creates two things; the operation record names both.
    if (newAdmin) c.get('audit')!.action = `新建租户并新增用户 ${newAdmin.username}`
    return admin(c, tenant, 201)
  })
  app.put('/admin/tenants/:id', audited('修改租户', 'tenant'), platformAdmin, async c => {
    const tenant = tenants.update(id(c.req.param('id')), await readJson(c))
    sql.slots.pump() // a raised SQL limit lets waiting calls start
    return admin(c, tenant)
  })
  app.post('/admin/tenants/:id/enable', audited('启用租户', 'tenant'), platformAdmin, c => admin(c, apis.setTenantStatus(id(c.req.param('id')), 'ACTIVE')))
  app.post('/admin/tenants/:id/disable', audited('停用租户', 'tenant'), platformAdmin, c => admin(c, apis.setTenantStatus(id(c.req.param('id')), 'DISABLED')))
  app.delete('/admin/tenants/:id', audited('删除租户', 'tenant'), platformAdmin, c => {
    void apis.deleteTenant(id(c.req.param('id')))
    return c.body(null, 202)
  })

  // Limits of SQL API calls across all tenants; a change applies from the next call, and raised limits start waiting calls.
  app.get('/admin/sql-settings', platformAdmin, c => admin(c, sql.settings.get(sql.slots.usage())))
  app.put('/admin/sql-settings', audited('修改自助 SQL 设置'), platformAdmin, async c => {
    sql.settings.save(await readJson(c))
    sql.slots.pump()
    return admin(c, sql.settings.get(sql.slots.usage()))
  })

  // Whether agents may manage APIs, and the shared identity service that identifies their owners (see AgentSettings).
  app.get('/admin/agent-settings', platformAdmin, c => admin(c, agentSettings.get()))
  app.put('/admin/agent-settings', audited('修改 Agent 管理设置'), platformAdmin, async c => admin(c, agentSettings.save(await readJson(c))))
  /** Which account a credential would act as, with the settings as edited. */
  app.post('/admin/agent-settings/test', audited('测试 Agent 身份识别'), platformAdmin, async c => {
    const input = await readJson(c)
    const verifier = agentSettings.verifier(integer(input, 'authConnectionId', '身份服务连接', 1, Number.MAX_SAFE_INTEGER), String(input.staffBinding ?? ''))
    const staffNo = await identifyAgent(verifier, c.req.header(TEST_CREDENTIAL_HEADER), trace => c.set('externalAuthTrace', trace)).catch(error => {
      // A bad test token does not mean the administrator's own session has expired.
      if (error instanceof HttpError && error.status === 401) throw bad(error.message)
      throw error
    })
    return admin(c, { staffNo, username: auth.accountOf(staffNo) ?? null, externalAuthTrace: c.get('externalAuthTrace') })
  })

  // Retention of logs, details, sync history and operation records; cleanup and the compression of older details.
  const logState = () => ({ settings: logSettings.get(), cleanup: maintenance.cleanupStatus(), compression: maintenance.compressionStatus() })
  app.get('/admin/log-settings', platformAdmin, c => admin(c, logState()))
  app.put('/admin/log-settings', audited('修改日志与存储设置'), platformAdmin, async c => {
    logSettings.save(await readJson(c))
    return admin(c, logState())
  })
  // ?sqlDays= counts what a retention of SQL calls not yet saved would remove, for the page to ask before shortening it.
  app.get('/admin/log-settings/preview', platformAdmin, c => {
    const sqlDays = c.req.query('sqlDays')
    return admin(c, maintenance.preview(sqlDays === undefined ? {} : { sqlDays: integer({ sqlDays: Number(sqlDays) }, 'sqlDays', 'sqlDays', 0, 3650) }))
  })
  app.post('/admin/log-settings/cleanup', audited('立即清理日志'), platformAdmin, c => {
    void maintenance.cleanup('MANUAL').catch(() => {})
    return admin(c, logState(), 202)
  })
  app.post('/admin/log-settings/compression/start', audited('开始压缩历史日志详情'), platformAdmin, c => {
    maintenance.startCompression()
    return admin(c, logState(), 202)
  })
  app.post('/admin/log-settings/compression/pause', audited('暂停压缩历史日志详情'), platformAdmin, async c => {
    await maintenance.pauseCompression()
    return admin(c, logState())
  })

  // The platform's running state; the space per table is worked out on request (see Monitor).
  app.get('/admin/monitor', platformAdmin, c => admin(c, { ...monitor.state(), latency: monitor.latencies() }))
  app.get('/admin/monitor/storage', platformAdmin, c => admin(c, monitor.storageReport()))
  app.post('/admin/monitor/storage', platformAdmin, c => admin(c, monitor.refreshStorage(), 202))

  // Online backups: a checked copy of the database with the key that decrypts it. Restoring is a manual step.
  app.get('/admin/backups', platformAdmin, c => admin(c, backups.list()))
  app.post('/admin/backups', audited('生成在线备份'), platformAdmin, async c => {
    const input = await readJson(c)
    return admin(c, await backups.start(input.check === 'full' ? 'full' : 'quick', c.get('user')), 202)
  })
  app.get('/admin/backups/:id/download', audited('下载在线备份'), platformAdmin, async c => {
    const { backup, stream } = await backups.download(id(c.req.param('id')))
    return c.body(stream, 200, { 'Content-Type': 'application/gzip', 'Content-Length': String(backup.archiveBytes),
      'Content-Disposition': `attachment; filename="${backup.filename}"`, 'Cache-Control': 'private, no-store' })
  })
  app.delete('/admin/backups/:id', audited('删除在线备份'), platformAdmin, async c => {
    await backups.remove(id(c.req.param('id')))
    return c.body(null, 204)
  })

  // Complete exports hold every tenant's data and the encryption key; tenant exports hold one tenant's own data.
  const exportRoutes = (path: string, guard: MiddlewareHandler<Env>, owner: (c: Ctx) => ExportOwner) => {
    app.get(path, guard, c => admin(c, exports.list(owner(c))))
    app.post(path, audited('生成数据导出', 'export'), guard, async c => admin(c, await exports.start(owner(c)), 202))
    app.get(`${path}/:id`, guard, c => admin(c, exports.get(owner(c), c.req.param('id'))))
    app.get(`${path}/:id/download`, audited('下载数据导出', 'export'), guard, async c => {
      const { job, stream } = await exports.download(owner(c), c.req.param('id'))
      return c.body(stream, 200, { 'Content-Type': 'application/gzip', 'Content-Length': String(job.bytes),
        'Content-Disposition': `attachment; filename="${job.filename}"`, 'Cache-Control': 'private, no-store' })
    })
    app.delete(`${path}/:id`, audited('删除数据导出', 'export'), guard, async c => {
      await exports.remove(owner(c), c.req.param('id'))
      return c.body(null, 204)
    })
  }
  exportRoutes('/admin/exports', platformAdmin, () => null)
  exportRoutes('/admin/tenant-exports', tenantAdmin, c => ({ tenantId: tenantOf(c), code: c.get('scope')!.code }))

  // ---- tenant: members and operation records ----

  app.get('/admin/members', tenantAdmin, c => admin(c, tenants.members(tenantOf(c))))
  app.get('/admin/members/candidates', tenantAdmin, c => admin(c, tenants.memberCandidates(tenantOf(c))))
  app.post('/admin/members', audited('添加成员', 'member'), tenantAdmin, async c => {
    const input = await readJson(c)
    // A password creates the account in the same step; tenant administrators never create platform administrators.
    const account = input.password == null ? undefined
      : await auth.prepareUser({ username: input.username, staffNo: input.staffNo ?? null, password: input.password, platformAdmin: false })
    const member = tenants.addMember(tenantOf(c), input, account)
    if (account) c.get('audit')!.action = '新增用户并添加成员'
    return admin(c, member, 201)
  })
  app.put('/admin/members/:username', audited('修改成员角色', 'member'), tenantAdmin,
    async c => admin(c, tenants.updateMember(tenantOf(c), c.req.param('username'), await readJson(c))))
  app.delete('/admin/members/:username', audited('移除成员', 'member'), tenantAdmin, c => {
    tenants.removeMember(tenantOf(c), c.req.param('username'))
    return c.body(null, 204)
  })
  // all=true is the platform view: every tenant's records and those outside any tenant.
  app.get('/admin/audit', tenantAdmin, c => {
    const all = c.req.query('all') === 'true'
    if (all && !c.get('scope')!.platformAdmin) throw forbidden('需要平台管理员权限')
    return admin(c, audit.list(all ? null : tenantOf(c), c.req.query()))
  })

  // ---- API keys ----

  app.get('/admin/keys', tenantAdmin, c => admin(c, auth.listKeys(tenantOf(c))))
  app.post('/admin/keys', audited('创建调用密钥', 'key'), tenantAdmin, async c => admin(c, auth.createKey(tenantOf(c), await readJson(c)), 201))
  app.put('/admin/keys/:id', audited('修改密钥授权', 'key'), tenantAdmin, async c => admin(c, auth.updateKey(tenantOf(c), id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/keys/:id', audited('吊销调用密钥', 'key'), tenantAdmin, c => {
    auth.deleteKey(tenantOf(c), id(c.req.param('id')))
    return c.body(null, 204)
  })

  // ---- data sources ----

  // Members choose a data source for an API by its name; where it points and as whom is for administrators.
  app.get('/admin/datasources', c => {
    const list = sources.list(tenantOf(c))
    return admin(c, c.get('scope')!.role === 'ADMIN' ? list
      : list.map(({ id, name, enabled, version, createdAt, updatedAt }) => ({ id, name, enabled, version, createdAt, updatedAt })))
  })
  app.post('/admin/datasources', audited('新增数据源', 'datasource'), tenantAdmin, async c => admin(c, sources.save(tenantOf(c), undefined, await readJson(c)), 201))
  app.put('/admin/datasources/:id', audited('修改数据源', 'datasource'), tenantAdmin,
    async c => admin(c, sources.save(tenantOf(c), id(c.req.param('id')), await readJson(c), sharingActor(c))))
  app.delete('/admin/datasources/:id', audited('删除数据源', 'datasource'), tenantAdmin, c => {
    sources.remove(tenantOf(c), id(c.req.param('id')))
    return c.body(null, 204)
  })
  app.post('/admin/datasources/:id/test', audited('测试数据源', 'datasource'), tenantAdmin,
    async c => admin(c, await sources.test(tenantOf(c), id(c.req.param('id'))).catch(withDetail)))

  // ---- shared connections ----

  // Members read the directory to edit access policies; changing it is for administrators.
  app.get('/admin/directory', c => admin(c, apis.directory.get(tenantOf(c))))
  app.put('/admin/directory', audited('修改人员目录配置'), tenantAdmin, async c => admin(c, apis.directory.save(tenantOf(c), await readJson(c), sharingActor(c))))
  app.put('/admin/directory/sharing', audited('修改人员目录共享'), platformAdmin, async c => admin(c, apis.directory.setShared(tenantOf(c), await readJson(c))))
  app.put('/admin/directory/source', audited('切换人员目录来源'), tenantAdmin, async c => admin(c, apis.directory.useShared(tenantOf(c), await readJson(c))))
  app.post('/admin/directory/preview', audited('预览人员目录'), tenantAdmin, async c => admin(c, await apis.directory.preview(tenantOf(c), await readJson(c)).catch(withDetail)))
  app.post('/admin/directory/sync', audited('同步人员目录'), tenantAdmin, async c => admin(c, await apis.directory.sync(tenantOf(c)).catch(withDetail)))
  app.get('/admin/directory/history', c => {
    const page = apis.directory.history(tenantOf(c), cursor(c.req.query(), 200, 50))
    return admin(c, isMember(c) ? { ...page, items: page.items.map(item => ({ ...item, error: memberMessage(item.error) })) } : page)
  })
  app.get('/admin/directory/members', c => admin(c, apis.directory.members(tenantOf(c), (c.req.query('search') ?? '').slice(0, 200), paging(c.req.query(), 200, 50))))
  app.post('/admin/directory/members/lookup', async c => admin(c, apis.directory.lookup(tenantOf(c), await readJson(c))))
  app.get('/admin/directory/options', c => admin(c, apis.directory.options(tenantOf(c))))
  app.get('/admin/directory/parameters', c => admin(c, apis.directory.parameters(tenantOf(c))))
  app.get('/admin/directory/history/:id/candidate', c => admin(c, apis.directory.candidate(tenantOf(c), id(c.req.param('id')), paging(c.req.query(), 200, 50))))
  app.post('/admin/directory/history/:id/force', audited('强制覆盖人员目录'), tenantAdmin,
    c => admin(c, apis.directory.force(tenantOf(c), id(c.req.param('id')), sharingActor(c))))
  app.post('/admin/access/preview', audited('预览人员授权'), async c => {
    const input = await readJson(c)
    if (typeof input.staffNo !== 'string' || !input.staffNo.trim() || input.staffNo.length > 300) throw bad('请填写工号')
    const draft = validatePolicy(input.policy, { ruleSets: true })
    if (draft.ruleSetId != null) apis.ruleSets.get(tenantOf(c), draft.ruleSetId)
    const { policy, ruleSet } = apis.ruleSets.resolve(tenantOf(c), draft)
    return admin(c, { ...apis.directory.decide(tenantOf(c), policy, input.staffNo.trim()), ...(ruleSet ? { ruleSet } : {}) })
  })
  // Rule sets for the staff authorization of many APIs. Members edit them as they edit APIs' own rules: not those that
  // APIs use which they may not change (see AccessRuleSets.refusal); locked says why.
  const ruleSetActor = (c: Ctx) => ({ username: c.get('user'), admin: c.get('scope')!.role === 'ADMIN' })
  const ruleSetView = (c: Ctx, set: AccessRuleSet) => ({ ...set, locked: apis.ruleSets.refusal(set.apis, ruleSetActor(c)) })
  app.get('/admin/access-rule-sets', c => admin(c, apis.ruleSets.list(tenantOf(c)).map(set => ruleSetView(c, set))))
  // Versions are read like the sets themselves, deleted sets' included; nobody changes them.
  app.get('/admin/access-rule-sets/history', c => admin(c, apis.ruleSets.history(tenantOf(c))))
  // What rules (of an old version, say) name that the current directory no longer has.
  app.post('/admin/access-rule-sets/compatibility', async c => admin(c, apis.directory.missing(tenantOf(c), validateRules(await readJson(c)))))
  app.get('/admin/access-rule-sets/:id', c => admin(c, ruleSetView(c, apis.ruleSets.get(tenantOf(c), id(c.req.param('id'))))))
  app.get('/admin/access-rule-sets/:id/versions', c => admin(c, apis.ruleSets.versions(tenantOf(c), id(c.req.param('id')))))
  app.get('/admin/access-rule-sets/:id/versions/:version', c => admin(c, apis.ruleSets.version(tenantOf(c), id(c.req.param('id')), id(c.req.param('version')))))
  app.post('/admin/access-rule-sets/:id/restore', audited('恢复授权规则集历史版本', 'rule-set'),
    async c => admin(c, apis.ruleSets.restore(tenantOf(c), id(c.req.param('id')), await readJson(c), ruleSetActor(c))))
  app.post('/admin/access-rule-sets', audited('新建授权规则集', 'rule-set'),
    async c => admin(c, apis.ruleSets.save(tenantOf(c), undefined, await readJson(c), ruleSetActor(c)), 201))
  app.put('/admin/access-rule-sets/:id', audited('修改授权规则集', 'rule-set'),
    async c => admin(c, apis.ruleSets.save(tenantOf(c), id(c.req.param('id')), await readJson(c), ruleSetActor(c))))
  app.delete('/admin/access-rule-sets/:id', audited('删除授权规则集', 'rule-set'), c => {
    apis.ruleSets.remove(tenantOf(c), id(c.req.param('id')), ruleSetActor(c))
    return c.body(null, 204)
  })

  // Members choose connections when editing APIs; the list holds no secrets. The full settings are for administrators.
  app.get('/admin/connections', c => admin(c, apis.connections.list(tenantOf(c))))
  app.get('/admin/connections/:id', tenantAdmin, c => admin(c, apis.connections.publicView(apis.connections.get(tenantOf(c), id(c.req.param('id'))))))
  app.post('/admin/connections', audited('新建连接', 'connection'), tenantAdmin,
    async c => admin(c, apis.connections.publicView(apis.connections.save(tenantOf(c), undefined, await readJson(c), sharingActor(c))), 201))
  app.put('/admin/connections/:id', audited('修改连接', 'connection'), tenantAdmin,
    async c => admin(c, apis.connections.publicView(apis.connections.save(tenantOf(c), id(c.req.param('id')), await readJson(c), sharingActor(c)))))
  app.delete('/admin/connections/:id', audited('删除连接', 'connection'), tenantAdmin, c => {
    apis.connections.remove(tenantOf(c), id(c.req.param('id')), sharingActor(c))
    return c.body(null, 204)
  })

  // ---- APIs ----

  app.get('/admin/projects', c => admin(c, apis.projects.list(tenantOf(c))))
  app.post('/admin/projects', audited('新建项目', 'project'), async c => admin(c, apis.projects.save(tenantOf(c), undefined, await readJson(c)), 201))
  app.put('/admin/projects/:id', audited('修改项目', 'project'), async c => admin(c, apis.projects.save(tenantOf(c), id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/projects/:id', audited('删除项目', 'project'), c => {
    apis.projects.remove(tenantOf(c), id(c.req.param('id')))
    return c.body(null, 204)
  })
  app.patch('/admin/projects/:id/apis', audited('调整项目接口', 'project'), async c => admin(c, apis.projects.changeMembers(tenantOf(c), id(c.req.param('id')), await readJson(c))))

  // Each user's own progress in the product tours of this tenant, members included; it is not an audited change.
  app.get('/admin/tours/:tour', c => admin(c, tours.get(tenantOf(c), c.get('user'), c.req.param('tour'))))
  app.put('/admin/tours/:tour', async c => {
    c.set('audit', null)
    return admin(c, tours.save(tenantOf(c), c.get('user'), c.req.param('tour'), await readJson(c)))
  })
  // The tenant's enabled open APIs for callers, as OpenAPI 3.0; only signed-in members can read it.
  app.get('/admin/api-docs', c => admin(c, openApi(apis.list(tenantOf(c)),
    { tenant: tenants.get(tenantOf(c)).name, origin: isHttps(c) ? new URL(c.req.url).origin.replace(/^http:/, 'https:') : new URL(c.req.url).origin })))
  app.get('/admin/apis', c => admin(c, apis.list(tenantOf(c)).map(api => ({ ...api, editable: mayChange(c, api), externalAuth: null, xingchen: null,
    syncError: isMember(c) ? memberMessage(api.syncError) : api.syncError }))))
  app.post('/admin/apis', audited('新建接口', 'api'), async c => {
    const input = await readJson(c)
    sqlApiAdmin(c, input.mode)
    return admin(c, apiView(c, apis.save(tenantOf(c), undefined, input, actor(c))), 201)
  })
  /** Verify the edited identity configuration without requiring a data source or SQL. */
  app.post('/admin/external-auth/test', audited('测试身份验证'), async c => {
    const input = await readJson(c)
    // An unsaved configuration sends requests wherever it says; members test the tenant's saved connections.
    if (input.connectionId == null && c.get('scope')?.role !== 'ADMIN') throw forbidden('需要租户管理员权限')
    const settings = input.connectionId != null
      ? apis.connections.auth(tenantOf(c), integer(input, 'connectionId', '身份服务连接', 1, Number.MAX_SAFE_INTEGER))
      : validateExternalAuth(input.externalAuth)
    const foreign = input.connectionId != null && sharedFrom(c, apis.connections.owner(Number(input.connectionId)))
    await externalAuth.verify(settings, c.req.header(TEST_CREDENTIAL_HEADER), trace => c.set('externalAuthTrace', foreign ? outcomeOnly(trace)
      : visibleAuthTrace(c, trace, tenantOf(c))),
      { tenantId: tenantOf(c) }).catch(error => {
      if (error instanceof HttpError && error.status === 401) throw bad(error.message)
      throw error
    })
    return admin(c, { externalAuthTrace: c.get('externalAuthTrace') })
  })
  /** Tests the configuration as currently edited, saved or not. */
  app.post('/admin/apis/test', audited('测试接口'), async c => {
    const input = await readJson(c)
    const api = body(input.api ?? null)
    const tenantId = tenantOf(c)
    const local = api.mode === 'MANUAL'
    sqlApiAdmin(c, api.mode)
    // Names and routes may still be unfilled; validate the selected execution mode.
    const draft = apis.validate(tenantId, {
      ...api, enabled: false, name: 'draft', code: 'draft', path: '/open/draft',
      mode: local || api.mode === 'SQL' || api.mode === 'XINGCHEN' ? api.mode : 'REALTIME',
      accessPolicy: api.accessPolicy ?? { enabled: api.auth === 'EXTERNAL' },
      params: api.mode === 'REALTIME' || api.mode === 'XINGCHEN' ? api.params : [],
    })
    const started = performance.now()
    const sqlTest = draft.mode === 'SQL' ? sqlTestLog(c, tenantId, draft, api, input.params ?? null) : undefined
    try {
      return await runTest(c, tenantId, draft, input, local, started, sqlTest)
    } catch (error) {
      sqlTest?.finish(error)
      throw error
    }
  })
  const runTest = async (c: Ctx, tenantId: number, draft: ReturnType<typeof apis.validate>, input: JsonObject, local: boolean, started: number,
                         sqlTest: ReturnType<typeof sqlTestLog> | undefined) => {
    const verified = draft.auth === 'EXTERNAL' ? await externalAuth.verify(apis.identityConfig(draft), c.req.header(TEST_CREDENTIAL_HEADER),
      trace => c.set('externalAuthTrace', visibleAuthTrace(c, trace, draft.authConnectionId === null ? tenantId : apis.connections.owner(draft.authConnectionId))),
      { tenantId }).catch(error => {
      // A bad test token does not mean the administrator's own session has expired.
      if (error instanceof HttpError && error.status === 401) throw bad(error.message)
      throw error
    }) : undefined
    // As for calls: staff authorization and the caller's directory fields, from one lookup.
    const identity = apis.caller({ ...draft, tenantId }, verified, null, value => c.set('authorization', value))
    if (local) return admin(c, { elapsedMs: Math.round(performance.now() - started), authorization: c.get('authorization'), externalAuthTrace: c.get('externalAuthTrace') })
    if (draft.mode === 'SQL') {
      // The statement to test comes as the call's parameters: {sql, maxRows}.
      const result = await sql.run({ ...draft, tenantId }, body(input.params ?? {}), { tenantCode: c.get('scope')!.code, staffNo: staffOf(draft, identity) },
        sqlTest!.trace, c.req.raw.signal).catch(error => {
        // Logged before the database's detail is added for the administrator: tenant members read the log's error.
        sqlTest!.finish(error)
        return withDetail(error)
      })
      sqlTest!.finish(null, result.rows.length)
      return admin(c, { elapsedMs: Math.round(performance.now() - started), queuedMs: result.queuedMs, count: result.rows.length,
        columns: result.columns, rows: result.rows, rowsJson: stringify(result.rows), truncated: result.truncated, truncatedBy: result.truncatedBy,
        authorization: c.get('authorization'), ...(c.get('externalAuthTrace') ? { externalAuthTrace: c.get('externalAuthTrace') } : {}) })
    }
    if (draft.mode === 'XINGCHEN') {
      const response = await xingchen.forward(draft, body(input.params ?? {}), identity, { tenantId, signal: c.req.raw.signal, blocking: true })
      return admin(c, { elapsedMs: Math.round(performance.now() - started), response: parse(await response.text()),
        externalAuthTrace: c.get('externalAuthTrace'), authorization: c.get('authorization') })
    }
    const rows = await apis.realtime({ ...draft, tenantId }, body(input.params ?? {}), { truncate: true, identity }).catch(error => withDetail(error, isMember(c)))
    // rowsJson is the result as the API returns it: the admin JSON sends numbers a browser would round as strings.
    return admin(c, { elapsedMs: Math.round(performance.now() - started), count: rows.length, rows, rowsJson: stringify(rows),
      authorization: c.get('authorization'), ...(c.get('externalAuthTrace') ? { externalAuthTrace: c.get('externalAuthTrace') } : {}) })
  }
  /**
   * An administrator's test of a self-service SQL API runs a statement as a call does, so it is kept in the call log
   * like one, under the audit retention of SQL calls, with the administrator's name. Kept: the whole statement, the
   * caller's staff number, data source, timing, rows, outcome and the database's message; not the result, the test
   * credential or the request headers.
   */
  const sqlTestLog = (c: Ctx, tenantId: number, draft: ReturnType<typeof apis.validate>, submitted: JsonObject, params: Json) => {
    const at = now(), started = performance.now()
    const trace = emptySqlTrace()
    // The statement is kept even when the test stops before running it (identity or authorization failed).
    if (isObject(params) && typeof params.sql === 'string') trace.text = loggedSql(params.sql)
    let apiId: number | null = null, version = 0
    if (typeof submitted.id === 'number' && Number.isSafeInteger(submitted.id)) {
      try { ({ id: apiId, version } = apis.get(tenantId, submitted.id)) } catch { apiId = null }
    }
    const named = (key: string, fallback: string) => typeof submitted[key] === 'string' && submitted[key].trim() ? submitted[key].trim().slice(0, 300) : fallback
    let logged = false
    return {
      trace,
      /** error null: the statement ran. Logged once, however the test ends. */
      finish(error: unknown, rows = 0) {
        if (logged) return
        logged = true
        const status = error === null ? 200 : c.req.raw.signal.aborted ? 499 : error instanceof HttpError ? error.status : 500
        const message = error === null ? null : c.req.raw.signal.aborted ? '调用方已断开' : (error as Error).message?.slice(0, 2000) || '测试失败'
        const requestTrace: CallRequestTrace = {
          method: 'POST', path: c.req.path, url: new URL(c.req.url).origin + c.req.path, urlTruncated: false, status, responseType: 'application/json',
          headers: '', headersTruncated: false, query: '', queryTruncated: false, body: null, bodyTruncated: false, bodyNote: '管理页面测试：SQL 原文见「SQL」，测试凭证和请求头不记录', clientAddress: clientAddress(c).slice(0, 200),
          api: { id: apiId ?? 0, name: named('name', '未保存的接口'), code: named('code', ''), path: named('path', ''), method: 'POST', mode: 'SQL',
            auth: draft.auth, version, datasourceId: draft.datasourceId, authConnectionId: draft.authConnectionId, authConnectionName: null,
            xingchenConnectionId: null, xingchenConnectionName: null, timeoutSeconds: draft.timeoutSeconds, maxRows: draft.maxRows, syncAt: null },
          authorization: c.get('authorization'), errorStage: error === null ? null : trace.queuedMs === null ? 'authorization' : 'query',
          responseBody: null, responseBodyTruncated: false, responseBodyNote: '自助 SQL 不记录结果数据，列名和行数见「SQL」', sql: trace,
        }
        logs.write({ tenantId, requestId: c.get('requestId'), at, apiId, mode: 'SQL', elapsedMs: performance.now() - started, rowCount: rows,
          ok: error === null, error: message, requestTrace, testBy: c.get('user') })
      },
    }
  }
  app.get('/admin/apis/:id', c => admin(c, apiView(c, apis.get(tenantOf(c), id(c.req.param('id'))))))
  app.put('/admin/apis/:id', audited('修改接口', 'api'), async c => {
    const input = await readJson(c), apiId = changeable(c)
    sqlApiAdmin(c, input.mode)
    return admin(c, apiView(c, apis.save(tenantOf(c), apiId, input, actor(c))))
  })
  app.delete('/admin/apis/:id', audited('删除接口', 'api'), async c => {
    await apis.remove(tenantOf(c), changeable(c), actor(c))
    return c.body(null, 204)
  })
  /** The API of the route, after checking that the user may change it. */
  const changeable = (c: Ctx) => {
    const api = apis.get(tenantOf(c), id(c.req.param('id')))
    assertMayChange(c, api)
    return api.id
  }
  app.post('/admin/apis/:id/enable', audited('启用接口', 'api'), c => admin(c, apiView(c, apis.setEnabled(tenantOf(c), changeable(c), true, actor(c)))))
  app.post('/admin/apis/:id/disable', audited('停用接口', 'api'), c => admin(c, apiView(c, apis.setEnabled(tenantOf(c), changeable(c), false, actor(c)))))
  app.post('/admin/apis/:id/copy', audited('复制接口', 'api'), c => {
    // Any member copies any API they see; the copy is their own.
    const api = apis.get(tenantOf(c), id(c.req.param('id')))
    sqlApiAdmin(c, api.mode)
    return admin(c, apiView(c, apis.copy(tenantOf(c), api.id, actor(c))), 201)
  })
  app.post('/admin/apis/:id/sync', audited('立即同步', 'api'), async c => admin(c, await apis.sync(tenantOf(c), changeable(c)).catch(error => withDetail(error, isMember(c)))))
  app.get('/admin/apis/:id/sync-history', c => {
    const page = apis.syncHistory(tenantOf(c), id(c.req.param('id')), cursor(c.req.query(), 200, 50))
    return admin(c, isMember(c) ? { ...page, items: page.items.map(item => ({ ...item, error: memberMessage(item.error) })) } : page)
  })
  app.get('/admin/apis/:id/index', c => admin(c, apis.indexState(tenantOf(c), id(c.req.param('id')))))
  app.post('/admin/apis/:id/index/rebuild', audited('重建筛选索引', 'api'), c => admin(c, apis.rebuildIndexes(tenantOf(c), changeable(c))))

  // The accounts that change an API besides administrators: its owners name others, administrators anyone.
  app.get('/admin/api-owners', c => admin(c, apis.owners.candidates(tenantOf(c)).map(({ username, staffNo }) =>
    ({ username, name: staffNo ? apis.directory.nameOf(tenantOf(c), staffNo) : null }))))
  app.put('/admin/apis/:id/owners', audited('修改接口负责人', 'api'), async c => {
    const input = await readJson(c), apiId = changeable(c), note = c.get('audit')!
    const { before, after } = apis.owners.replace(tenantOf(c), apiId, input, !isMember(c))
    note.target = `${note.target} · ${before.join('、') || '无'} → ${after.join('、') || '无'}`
    return admin(c, apiView(c, apis.get(tenantOf(c), apiId)))
  })
  /** Adds owners to many APIs at once, such as those an upgrade found no creator for. */
  app.patch('/admin/api-owners', audited('添加接口负责人'), async c => {
    const input = await readJson(c), tenantId = tenantOf(c)
    const ids = list(input, 'apiIds', '接口').map(value => integer({ value }, 'value', '接口 ID', 1, Number.MAX_SAFE_INTEGER))
    if (!ids.length || ids.length > 500) throw bad('请选择 1 到 500 个接口')
    for (const apiId of ids) assertMayChange(c, apis.get(tenantId, apiId))
    const names = apis.owners.addTo(tenantId, ids, input)
    c.get('audit')!.target = `${names.join('、')} · 接口 ${ids.map(apiId => `#${apiId}`).join('、')}`
    return admin(c, { count: ids.length })
  })

  // ---- stored rows ----

  app.get('/admin/apis/:id/rows', async c => {
    const { page, pageSize } = paging(c.req.query(), 200, 50)
    return admin(c, await apis.rows(tenantOf(c), id(c.req.param('id')), page, pageSize, c.req.query('search') ?? ''))
  })
  app.post('/admin/apis/:id/rows', audited('新增数据行', 'api'), async c => {
    const input = await readJson(c)
    return admin(c, apis.createRow(tenantOf(c), changeable(c), input), 201)
  })
  app.put('/admin/apis/:id/rows/:key', audited('修改数据行', 'api'), async c => {
    const input = await readJson(c)
    const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    return admin(c, apis.updateRow(tenantOf(c), changeable(c), c.req.param('key'), version, body(input.data ?? null)))
  })
  app.delete('/admin/apis/:id/rows/:key', audited('删除数据行', 'api'), c => {
    const version = integer({ version: Number(c.req.query('version')) }, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    apis.deleteRow(tenantOf(c), changeable(c), c.req.param('key'), version)
    return c.body(null, 204)
  })
  app.patch('/admin/apis/:id/rows/:key/remark', audited('修改行备注', 'api'), async c => {
    const input = await readJson(c)
    const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    return admin(c, apis.updateRemark(tenantOf(c), changeable(c), c.req.param('key'), version, input.remark))
  })
  app.post('/admin/apis/:id/rows/:key/move', audited('调整行顺序', 'api'), async c => {
    const position = integer(await readJson(c), 'position', '位置', 1, Number.MAX_SAFE_INTEGER)
    await apis.moveRow(tenantOf(c), changeable(c), c.req.param('key'), position)
    return c.body(null, 204)
  })
  app.delete('/admin/apis/:id/sort', audited('恢复默认排序', 'api'), async c => {
    await apis.resetSort(tenantOf(c), changeable(c))
    return c.body(null, 204)
  })

  // Platform administrators also see, in the default tenant, the calls that matched no API.
  const logView = (c: Ctx): LogView => ({ tenantId: tenantOf(c), unrouted: c.get('scope')!.platformAdmin && tenantOf(c) === DEFAULT_TENANT })
  app.get('/admin/logs', c => admin(c, logs.list(logView(c), c.req.query())))
  app.get('/admin/logs/stats', c => admin(c, logs.stats(logView(c))))
  // Tenant members see how a call went; the statements of SQL APIs and the database's messages about them are for
  // tenant administrators, and identity service details for those who may see the service (logTraceFor).
  const logReader = (c: Ctx) => { const scope = c.get('scope')!; return { tenantId: scope.tenantId, role: scope.role, platformAdmin: scope.platformAdmin } }
  app.get('/admin/logs/:id/external-auth', c => admin(c, logTraceFor(logs.externalAuthDetail(logView(c), id(c.req.param('id'))), logReader(c))))
  // The rule set version a call was authorized by, as it was then; never the set's current rules in its place.
  app.get('/admin/logs/:id/authorization-rules', c => {
    const ruleSet = logs.detail(logView(c), id(c.req.param('id'))).request?.authorization?.ruleSet
    if (!ruleSet) throw notFound('这次调用没有使用授权规则集')
    return admin(c, apis.ruleSets.version(tenantOf(c), ruleSet.id, ruleSet.version))
  })
  app.get('/admin/logs/:id/details', c => {
    const detail = logs.detail(logView(c), id(c.req.param('id')))
    const reader = logReader(c)
    return admin(c, { ...detail, request: detail.request && reader.role !== 'ADMIN' ? withoutStatement(detail.request) : detail.request,
      externalAuth: detail.externalAuth && logTraceFor(detail.externalAuth, reader) })
  })

  // ---- agents: managing APIs with their owner's identity (docs/agent-api-management-design.md) ----

  // Never a session cookie, so no CSRF header is needed; every request is verified anew, so a revoked credential, a
  // number bound to another account and a lost membership all count at once.
  app.use('/agent/v1/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    const verifier = agentSettings.active()
    const token = c.req.header(TELE_TOKEN_HEADER)
    if (!token) throw unauthorized(`缺少请求头 ${TELE_TOKEN_HEADER}`)
    const staffNo = await identifyAgent(verifier, token)
    c.set('staffNo', staffNo)
    c.set('agentVerifier', verifier)
    const username = auth.accountOf(staffNo)
    if (username === undefined) {
      const error = forbidden(`工号 ${staffNo} 没有绑定 DataBridge 账号，请联系平台管理员在「账号」页设置统一工号`)
      record(c, '（未绑定账号）', 'Agent 访问', null, error.status, error.message)
      throw error
    }
    c.set('user', username)
    if (c.req.path !== '/agent/v1/me') {
      const code = c.req.header(TENANT_HEADER)
      const open = tenants.account(username).tenants.filter(tenant => tenant.status === 'ACTIVE')
      // Unlike the pages, no silent default: an agent must not work in a tenant its owner did not mean.
      if (!code && open.length !== 1) {
        throw open.length ? bad(`请用请求头 ${TENANT_HEADER} 指定租户编码：${open.map(tenant => `${tenant.code}（${tenant.name}）`).join('、')}`)
          : forbidden(`账号 ${username} 没有可用的租户，请联系租户管理员添加为成员`)
      }
      const scope = tenants.resolve(username, code || open[0].code)
      if (!scope) throw notFound('租户不存在或没有访问权限')
      if (scope.status !== 'ACTIVE' && c.req.method !== 'GET') throw forbidden('租户已停用，只能查看')
      c.set('scope', scope)
    }
    await next()
    // Being asked for confirmation is not an attempt yet; dry runs take their note back.
    const note = c.get('audit')
    if (note && !(c.error instanceof ConfirmError)) {
      record(c, username, note.action, note.target, c.res.status, c.error ? failure(c.error) : null)
    }
  })
  const agentApi = (c: Ctx, api: Api) => agentView(api, isMember(c) ? memberMessage(api.syncError) : api.syncError, mayChange(c, api))
  /** Whether to check only. Anything but true or false is refused: a misspelt check must not turn into a change. */
  const dryRun = (c: Ctx) => {
    const value = c.req.query('dryRun') ?? 'false'
    if (value !== 'true' && value !== 'false') throw bad('dryRun 只能是 true 或 false')
    if (value === 'true') c.set('audit', null)
    return value === 'true'
  }
  /** Operations without a dry run say so rather than being carried out. */
  const forReal = (c: Ctx) => { if (c.req.query('dryRun') !== undefined) throw bad('这个操作不支持 dryRun') }
  const impactNow = (api: Api) => impactOf(db, api, logSettings.get().requestDays)
  const versionOf = (input: JsonObject) => integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
  /** The API of the route, as the agent last read it. Nothing else runs between this and the change that follows. */
  const unchanged = (c: Ctx, version: number) => {
    const api = apis.get(tenantOf(c), id(c.req.param('id')))
    assertEditable(api)
    assertMayChange(c, api)
    if (api.version !== version) throw conflict('API 配置已被修改，请重新读取后再操作')
    return api
  }

  app.get('/agent/v1/me', c => {
    const { username, platformAdmin, tenants: list } = tenants.account(c.get('user'))
    return send(c, { username, staffNo: c.get('staffNo'), platformAdmin, tenants: list.map(({ code, name, status, role }) => ({ code, name, status, role })) })
  })
  /** What a new API can be made of in this tenant: names and IDs only. */
  app.get('/agent/v1/options', c => {
    const { tenantId, code, role } = c.get('scope')!
    const verifier = c.get('agentVerifier')
    return send(c, {
      tenant: { code, name: tenants.get(tenantId).name, role }, pathPrefix: tenantId === DEFAULT_TENANT ? '/open/' : `/open/${code}/`, modes: AGENT_MODES,
      datasources: sources.list(tenantId).map(({ id, name, enabled }) => ({ id, name, enabled })),
      identityConnections: apis.connections.list(tenantId).filter(connection => connection.kind === 'EXTERNAL_AUTH').map(({ id, name, bindings }) => ({ id, name,
        default: id === verifier.connectionId, parameters: bindings.map(({ name, type }) => ({ name, type })) })),
      staffBinding: verifier.binding.name,
      staffParameters: apis.directory.parameters(tenantId).parameters.map(({ name, label }) => ({ name, label })),
      projects: apis.projects.list(tenantId).map(({ id, name }) => ({ id, name })),
      ruleSets: apis.ruleSets.list(tenantId).map(({ id, name, description }) => ({ id, name, description })),
    })
  })
  /** The departments, posts and employment types a new API's rules can name. */
  app.get('/agent/v1/directory', c => send(c, directoryOptions(apis.directory, tenantOf(c), (c.req.query('search') ?? '').trim().slice(0, 200))))
  app.get('/agent/v1/apis', c => {
    const search = (c.req.query('search') ?? '').trim().toLowerCase()
    const project = c.req.query('projectId'), projectId = project === undefined ? undefined : id(project)
    return send(c, apis.list(tenantOf(c)).filter(api => (projectId === undefined || api.projectIds.includes(projectId))
      && [api.name, api.code, api.path].some(value => value.toLowerCase().includes(search))).map(api => agentSummary(api, mayChange(c, api))))
  })
  app.get('/agent/v1/apis/:id', c => send(c, agentApi(c, apis.get(tenantOf(c), id(c.req.param('id'))))))
  app.post('/agent/v1/apis', audited('新建接口'), async c => {
    const dry = dryRun(c), input = await readJson(c), tenantId = tenantOf(c)
    const after = apis.save(tenantId, undefined, agentCreateInput(input, c.get('agentVerifier')), actor(c), { dryRun: dry })
    if (!dry) c.get('audit')!.target = audit.describe('api', tenantId, String(after.id))
    // A rehearsal's ID and version were undone with it.
    return send(c, { dryRun: dry, api: { ...agentApi(c, after), ...(dry ? { id: null, version: null } : {}) }, changes: changesOf(undefined, after),
      warnings: [...warningsOf(undefined, after, input), ...unmatchedWarnings(apis.directory, after)] }, dry ? 200 : 201)
  })
  /** Saves another configuration of an API, or shows what that would do. Moving an API that is in use needs confirmation. */
  const change = (c: Ctx, dry: boolean, before: Api, input: JsonObject, given: JsonObject, confirm: Json | undefined, action: 'UPDATE' | 'RESTORE') => {
    const save = (dryRun: boolean) => apis.save(before.tenantId, before.id, input, actor(c), { dryRun, action })
    // Rehearsed first when the address may change, so that nobody is asked to confirm what could not be saved.
    const preview = dry || before.enabled && (input.path !== before.path || input.method !== before.method) ? save(true) : undefined
    const impact: ApiImpact | null = preview && before.enabled && moved(before, preview) ? impactNow(before) : null
    if (impact && !dry && confirm !== before.code) throw new ConfirmError('修改启用中接口的调用地址', before.code, impact)
    const after = dry ? preview! : save(false)
    return send(c, { dryRun: dry, api: { ...agentApi(c, after), ...(dry ? { version: before.version } : {}) }, changes: changesOf(before, after),
      warnings: warningsOf(before, after, given), ...(impact ? { confirm: before.code, impact } : {}) })
  }
  app.patch('/agent/v1/apis/:id', audited('修改接口', 'api'), async c => {
    const dry = dryRun(c), { confirm, ...input } = await readJson(c)
    const before = apis.get(tenantOf(c), id(c.req.param('id')))
    assertEditable(before)
    assertMayChange(c, before)
    return change(c, dry, before, agentUpdateInput(before, input), body(input.changes ?? null), confirm, 'UPDATE')
  })
  app.post('/agent/v1/apis/:id/restore', audited('恢复接口版本', 'api'), async c => {
    const dry = dryRun(c), input = await readJson(c)
    known(input, ['version', 'to', 'confirm'])
    const before = unchanged(c, versionOf(input))
    const { config } = apis.versions.get(before.tenantId, before.id, integer(input, 'to', '要恢复的版本号', 1, Number.MAX_SAFE_INTEGER))
    return change(c, dry, before, agentRestoreInput(before, config), {}, input.confirm, 'RESTORE')
  })
  app.post('/agent/v1/apis/:id/enable', audited('启用接口', 'api'), async c => {
    forReal(c)
    const input = await readJson(c)
    known(input, ['version'])
    const before = unchanged(c, versionOf(input))
    if (before.enabled) throw conflict('接口已经是启用状态')
    const after = apis.setEnabled(before.tenantId, before.id, true, actor(c))
    return send(c, { api: agentApi(c, after), warnings: after.mode === 'SNAPSHOT' && !after.syncAt
      ? [`接口还没有数据，首次同步时间为 ${apis.get(before.tenantId, before.id).nextSyncAt ?? '未知'}；需要立即同步请在页面操作。`] : [] })
  })
  app.post('/agent/v1/apis/:id/disable', audited('停用接口', 'api'), async c => {
    forReal(c)
    const input = await readJson(c)
    known(input, ['version', 'confirm'])
    const before = unchanged(c, versionOf(input))
    if (!before.enabled) throw conflict('接口已经是停用状态')
    if (input.confirm !== before.code) throw new ConfirmError('停用接口', before.code, impactNow(before))
    return send(c, { api: agentApi(c, apis.setEnabled(before.tenantId, before.id, false, actor(c))), warnings: [] })
  })
  app.delete('/agent/v1/apis/:id', audited('删除接口', 'api'), async c => {
    forReal(c)
    const before = unchanged(c, versionOf({ version: Number(c.req.query('version')) })), impact = impactNow(before)
    assertDeletable(before, impact)
    if (c.req.query('confirm') !== before.code) throw new ConfirmError('删除接口', before.code, impact)
    await apis.remove(before.tenantId, before.id, actor(c))
    // What it was is still there to make it again from.
    return send(c, { id: before.id, deleted: true, lastVersion: before.version })
  })

  const AGENT_TEST_ROWS = 20
  /** Runs an API's SQL as its owner would call it, saved ({id}), with changes ({id, changes}) or new ({changes}). */
  app.post('/agent/v1/apis/test', audited('试运行接口'), async c => {
    const input = await readJson(c), tenantId = tenantOf(c), verifier = c.get('agentVerifier')
    known(input, ['id', 'changes', 'params'])
    const current = input.id == null ? undefined : apis.get(tenantId, integer(input, 'id', '接口 ID', 1, Number.MAX_SAFE_INTEGER))
    if (current) assertEditable(current)
    const configured = !current ? agentCreateInput(body(input.changes ?? null), verifier)
      : input.changes == null ? current as unknown as JsonObject : agentUpdateInput(current, { version: current.version, changes: input.changes })
    if (configured.mode === 'MANUAL') throw bad('手工维护接口没有 SQL，不需要试运行')
    const draft = apis.validate(tenantId, { ...configured, enabled: false, name: 'draft', code: 'draft', path: '/open/draft' })
    const target = current ? audit.describe('api', tenantId, String(current.id)) : '未保存的接口'
    c.get('audit')!.target = `${target} · SQL：${draft.sql!.slice(0, 4000)}`
    // As on the pages, the SQL of a synced API, which has no parameters, runs like a realtime one.
    const api = { ...draft, mode: 'REALTIME' as const, tenantId }
    const started = performance.now()
    let identity: QueryIdentity | undefined
    if (api.auth === 'EXTERNAL') {
      // The credential goes to the service that has just verified it, and nowhere else.
      if (api.authConnectionId !== verifier.connectionId) throw forbidden('接口使用的身份服务不是 Agent 管理指定的那个，不能用你的令牌试运行；请在页面测试')
      const verified = await externalAuth.verify(apis.identityConfig(api), api.externalAuth!.inputPrefix + c.req.header(TELE_TOKEN_HEADER), undefined, { tenantId })
      let decision: AccessDecision | undefined
      try {
        identity = apis.caller(api, verified, null, value => { decision = value })
      } catch (error) {
        if (decision && !decision.allowed && error instanceof HttpError && error.status === 403) {
          throw forbidden(`试运行按你本人的权限执行，你不在这个接口的允许范围内（${decision.reason}）`)
        }
        throw error
      }
    }
    const limit = Math.min(AGENT_TEST_ROWS, api.maxRows)
    const rows = await apis.realtime({ ...api, maxRows: limit + 1 }, body(input.params ?? {}), { truncate: true, identity,
      call: { slot: () => queries.take(tenantId), signal: c.req.raw.signal } }).catch(error => withDetail(error, isMember(c)))
    return send(c, { elapsedMs: Math.round(performance.now() - started), count: Math.min(rows.length, limit), more: rows.length > limit, rows: rows.slice(0, limit) })
  })
  // By ID alone: the versions of a deleted API are what it can be made again from.
  app.get('/agent/v1/apis/:id/versions', c => {
    const page = apis.versions.list(tenantOf(c), id(c.req.param('id')), cursor(c.req.query(), 200, 50))
    if (!page.items.length && c.req.query('before') === undefined) throw notFound('接口不存在')
    return send(c, page)
  })
  app.get('/agent/v1/apis/:id/versions/:version', c => {
    const { config, ...version } = apis.versions.get(tenantOf(c), id(c.req.param('id')), id(c.req.param('version')))
    // Encrypted, but still not an agent's business.
    const { xingchen: _xingchen, xingchenConnectionId: _connection, ...shown } = config
    return send(c, { ...version, config: shown })
  })

  // ---- open API ----

  function pagination(api: Api, input: JsonObject) {
    const allowed = api.mode === 'REALTIME' ? api.params.map(param => param.name) : api.filters
    const pageKey = Object.hasOwn(input, '_page') && !allowed.includes('_page') ? '_page' : allowed.includes('page') ? null : 'page'
    const sizeKey = Object.hasOwn(input, '_pageSize') && !allowed.includes('_pageSize') ? '_pageSize' : allowed.includes('pageSize') ? null : 'pageSize'
    if (!(pageKey && Object.hasOwn(input, pageKey) || sizeKey && Object.hasOwn(input, sizeKey))) {
      return { input, page: undefined, pageSize: undefined }
    }
    const read = (key: string | null, label: string, fallback: number, max: number) => {
      const value = key ? input[key] : undefined
      if (value === undefined) return fallback
      const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
      return integer({ value: number }, 'value', label, 1, max)
    }
    const page = read(pageKey, '页码', 1, 1_000_000)
    const pageSize = read(sizeKey, '每页条数', Math.min(100, api.maxRows), Math.min(100_000, api.maxRows))
    const params = { ...input }
    if (pageKey) delete params[pageKey]
    if (sizeKey) delete params[sizeKey]
    return { input: params, page, pageSize }
  }

  app.all('/open/dataskill/*', async c => {
    const started = performance.now()
    let authorization: AccessDecision | undefined
    c.set('completeCall', response => {
      logs.write({ tenantId: DEFAULT_TENANT, requestId: c.get('requestId'), at: now(), apiId: null, mode: 'DATASKILL',
        elapsedMs: performance.now() - started, rowCount: 0, ok: response.ok,
        error: response.ok ? null : `HTTP ${response.status}`,
        requestTrace: { method: c.req.method, path: c.req.path, status: response.status, responseType: response.headers.get('content-type'),
          headers: '[REDACTED]', headersTruncated: false, query: '', queryTruncated: false, body: null, bodyTruncated: false, bodyNote: 'Studio 请求正文不记录', authorization } })
    })
    return dataskill.forward(c.req.raw, c.get('requestId'), value => { authorization = value })
  })

  app.all('/open/*', async c => {
    const started = performance.now()
    const at = now()
    const requestId = c.get('requestId')
    const api = apis.findOpen(c.req.path, c.req.method)
    if (api?.auth === 'EXTERNAL') c.header('Cache-Control', 'private, no-store')
    const diagnostic = callDiagnostics(c.req.raw, api, clientAddress(c), api !== undefined)
    c.set('callDiagnostic', diagnostic)
    let count = 0
    let error: string | null = null
    let externalAuthTrace: ExternalAuthTrace | undefined
    let streamOwnsLog = false
    let responseReady = false, logged = false
    let streamOutcome: { failure: string | null } | undefined
    const writeLog = (failure: string | null) => {
      if (logged) return
      diagnostic.finish(failure !== null)
      logs.write({ tenantId: api?.tenantId ?? null, requestId, at, apiId: api?.id ?? null, mode: api?.mode ?? null,
        elapsedMs: performance.now() - started, rowCount: count, ok: failure === null,
        error: failure === null ? null : diagnostic.error(failure), externalAuthTrace, requestTrace: diagnostic.trace })
      logged = true
    }
    // Persist final response headers and the actual error response produced by onError.
    // A stream can finish before response middleware runs; either ordering must log exactly once.
    c.set('completeCall', response => {
      diagnostic.captureResponse(response)
      responseReady = true
      if (!streamOwnsLog) writeLog(error)
      else if (streamOutcome) writeLog(streamOutcome.failure)
    })
    try {
      if (api && !['GET', 'HEAD'].includes(c.req.method)) diagnostic.captureBody(await c.req.text())
      diagnostic.stage('routing')
      if (!api) throw notFound('接口不存在或未启用')
      diagnostic.stage('access')
      if (!['PUBLIC', 'API_KEY', 'EXTERNAL'].includes(api.auth)) throw new HttpError(503, '访问方式无效，请重新配置接口')
      if (api.auth === 'API_KEY') auth.authorizeKey(c.req.header('X-API-Key'), api.id)
      if (!userAgentAllowed(api.userAgents, c.req.header('User-Agent'))) throw forbidden('User-Agent 不被允许')
      if (api.auth === 'EXTERNAL') diagnostic.stage('identity')
      // The service's owner at the time of the call is stored with the details, which readers then see by logTraceFor.
      // Every secret is redacted before the details are stored, whoever owns the service (as in tests).
      const owner = api.authConnectionId === null ? api.tenantId : apis.connections.owner(api.authConnectionId) ?? api.tenantId
      let identity = api.auth === 'EXTERNAL'
        ? await externalAuth.verify(apis.identityConfig(api), api.externalAuth ? c.req.header(api.externalAuth.inputHeader) : undefined,
          trace => { externalAuthTrace = { ...trace, ownerTenantId: owner, ...(api.authConnectionId === null ? {} : { connectionId: api.authConnectionId }) } },
          { tenantId: api.tenantId }) : undefined
      if (api.auth === 'EXTERNAL') {
        diagnostic.stage('authorization')
        identity = apis.caller(api, identity, api.version, value => { diagnostic.trace.authorization = value })
      }
      diagnostic.stage(api.mode === 'XINGCHEN' ? 'forward' : 'query')
      const input: JsonObject = api.method === 'GET' ? c.req.query() : await readJson(c)
      if (api.mode === 'SQL') {
        const trace = emptySqlTrace()
        diagnostic.trace.sql = trace
        diagnostic.parameters(Object.hasOwn(input, 'maxRows') ? { maxRows: input.maxRows } : {})
        const result = await sql.run(api, input, { tenantCode: tenants.get(api.tenantId).code, staffNo: staffOf(api, identity) }, trace, c.req.raw.signal)
          .catch(error => {
            if (error instanceof HttpError && error.status === 503) c.header('Retry-After', '5')
            throw error
          })
        count = result.rows.length
        diagnostic.stage('response')
        return await sendSql(c, result, trace.executionMs ?? 0)
      }
      if (api.mode === 'XINGCHEN') {
        diagnostic.parameters(input)
        if (api.auth !== 'EXTERNAL') throw new HttpError(503, '星辰转发必须使用外部身份验证')
        const response = await xingchen.forward(api, input, identity, { tenantId: api.tenantId, signal: c.req.raw.signal,
          onResponseBody: diagnostic.captureResponseBody, onStreamDone: (failure, summary) => {
            diagnostic.captureStream(summary)
            streamOutcome = { failure }
            if (responseReady && streamOwnsLog) writeLog(failure)
        } })
        streamOwnsLog = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false
        diagnostic.stage(streamOwnsLog ? 'stream' : 'response')
        return response
      }
      const paging = pagination(api, input)
      diagnostic.parameters(paging.input, paging.page, paging.pageSize)
      let rows: Row[] | undefined
      let stored: OpenResult | undefined
      let total: number | undefined
      if (api.mode !== 'REALTIME') {
        stored = await apis.queryStored(api, paging.input, identity, paging.page, paging.pageSize)
        total = stored.total
      } else {
        // Stored rows are read by the row workers; only queries against the tenant's databases take a slot, and a call
        // that waits for an identical one in flight takes none.
        const timing = emptyTiming()
        const queryTiming: QueryCallTiming = { slots: null, acquireMs: 0, newConnection: false, pool: null, executeMs: 0, readMs: 0,
          convertMs: 0, serializeMs: 0, joined: null }
        diagnostic.trace.queryTiming = queryTiming
        const call: CallOptions = { requestId, timing, signal: c.req.raw.signal, joined: leader => { queryTiming.joined = leader },
          slot: () => {
            queryTiming.slots = queries.usage(api.tenantId)
            return queries.take(api.tenantId)
          } }
        try {
          if (paging.page !== undefined && paging.pageSize !== undefined) {
            const result = await apis.queryPage(api, paging.input, paging.page, paging.pageSize, identity, call)
            rows = result.rows
            total = result.total
          } else {
            rows = await apis.query(api, paging.input, identity, call)
          }
        } finally {
          Object.assign(queryTiming, { acquireMs: Math.round(timing.acquireMs), newConnection: timing.newConnection,
            pool: queryTiming.joined || !timing.pool.max ? null : timing.pool, executeMs: Math.round(timing.executeMs),
            readMs: Math.round(timing.readMs), convertMs: Math.round(timing.convertMs) })
        }
      }
      count = stored ? stored.count : rows!.length
      const meta: Record<string, Json> = { count, source: api.mode, request_id: requestId }
      if (api.mode === 'SNAPSHOT') meta.last_sync_time = api.syncAt
      if (total !== undefined) {
        meta.page = paging.page!
        meta.page_size = paging.pageSize!
        meta.total = total
        meta.total_pages = Math.ceil(total / paging.pageSize!)
        meta.has_more = paging.page! * paging.pageSize! < total
      }
      diagnostic.stage('response')
      if (stored) return sendRows(c, stored.chunks, stored.preview.map(row => parse(row)), meta)
      const serializing = performance.now()
      const chunks = await rowChunks(rows!)
      if (diagnostic.trace.queryTiming) diagnostic.trace.queryTiming.serializeMs = Math.round(performance.now() - serializing)
      return sendRows(c, chunks, rows!, meta)
    } catch (e) {
      error = e instanceof HttpError ? e.message : '服务器内部错误'
      throw e
    }
  })

  // ---- admin UI ----

  if (existsSync(config.webDir)) app.use('/*', serveStatic({ root: config.webDir }))

  app.notFound(c => send(c, { code: 40401, message: '资源不存在', request_id: c.get('requestId') }, 404))

  return app
}
