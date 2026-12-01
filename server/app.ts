import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { getConnInfo } from '@hono/node-server/conninfo'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Api, Apis, Row } from './apis.ts'
import { userAgentAllowed } from './apis.ts'
import { Exports } from './exports.ts'
import type { Auth } from './auth.ts'
import { Audit, type AuditResource } from './audit.ts'
import type { Config } from './config.ts'
import { now, type Db } from './db.ts'
import { bad, forbidden, HttpError, notFound, unauthorized } from './errors.ts'
import { body, id, integer } from './input.ts'
import { parse, stringify, stringifyForBrowser, type Json, type JsonObject } from './json.ts'
import type { Logs } from './logs.ts'
import { SourceError } from './query.ts'
import type { Sources } from './sources.ts'
import { ExternalAuth, TEST_CREDENTIAL_HEADER, validateExternalAuth } from './external-auth.ts'
import type { ExternalAuthTrace } from './auth-diagnostics.ts'
import { Xingchen } from './xingchen.ts'
import { DataSkill } from './dataskill.ts'
import { callDiagnostics, dataPreview } from './request-diagnostics.ts'
import { pause } from './row-store.ts'
import type { OpenResult } from './row-worker.ts'
import { validatePolicy, type AccessDecision } from './access.ts'

type Env = { Variables: { requestId: string; user: string; externalAuthTrace: ExternalAuthTrace | undefined;
  authorization: AccessDecision | undefined; audit: { action: string; target: string | null } | undefined;
  callDiagnostic: ReturnType<typeof callDiagnostics> | undefined; completeCall: ((response: Response) => void) | undefined } }
type Ctx = Context<Env>

export interface Services { config: Config; db: Db; auth: Auth; sources: Sources; apis: Apis; logs: Logs; audit?: Audit; exports?: Exports }

const COOKIE = 'databridge_session'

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
async function rowChunks(rows: Row[]): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for (let start = 0; start < rows.length; start += 5000) {
    if (start) await pause()
    chunks.push(Buffer.from((start ? ',' : '') + stringify(rows.slice(start, start + 5000)).slice(1, -1)))
  }
  return chunks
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

/** Data-source errors carry PostgreSQL's message; only administrators get to see it. */
function withDetail(error: unknown): never {
  if (error instanceof SourceError) throw new HttpError(error.status, `${error.message}：${error.detail}`)
  throw error
}

export function createApp({ config, db, auth, sources, apis, logs, audit = new Audit(db), exports = new Exports(config) }: Services) {
  const app = new Hono<Env>()
  const externalAuth = new ExternalAuth(config.maxConcurrentQueries)
  const dataskill = new DataSkill(config, apis.connections, externalAuth, apis.directory)
  const xingchen = new Xingchen(config.maxConcurrentQueries)
  let activeQueries = 0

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
    at: now(), username, action, target, method: c.req.method, path: c.req.path, status, ok: error === null, error,
    client: clientAddress(c), requestId: c.get('requestId'),
  })
  /** Names the operation of an admin route for the operation record; the /admin middleware writes it. */
  const audited = (action: string, resource?: AuditResource): MiddlewareHandler<Env> => async (c, next) => {
    const params = c.req.param() as Record<string, string | undefined>
    const note = { action, target: resource ? audit.describe(resource, params.id ?? params.username, params.key) : null }
    c.set('audit', note)
    await next()
    if (resource && note.target === null && (c.res.status === 201 || c.res.status === 202)) {
      const created = await c.res.clone().json().catch(() => null) as { id?: number | string; username?: string } | null
      const key = created?.id ?? created?.username
      if (key !== undefined) note.target = audit.describe(resource, String(key))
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

  app.use(bodyLimit({ maxSize: 2 * 1024 * 1024, onError: c => send(c, { code: 41301, message: '请求体过大', request_id: c.get('requestId') }, 413) }))

  app.onError((error, c) => {
    const requestId = c.get('requestId')
    // Only authenticated administration tests receive verifier diagnostics.
    const externalAuthTrace = c.req.path.startsWith('/admin/') && c.get('user') ? c.get('externalAuthTrace') : undefined
    const authorization = c.req.path.startsWith('/admin/') && c.get('user') ? c.get('authorization') : undefined
    if (error instanceof HttpError) {
      return send(c, { code: error.code, message: error.message, request_id: requestId,
        ...(externalAuthTrace ? { externalAuthTrace } : {}), ...(authorization ? { authorization } : {}) }, error.status, !!externalAuthTrace)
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

  app.get('/auth/session', c => admin(c, { username: auth.session(getCookie(c, COOKIE)) ?? null }))

  app.post('/auth/login', async c => {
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
    return admin(c, { username })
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
    c.header('Cache-Control', 'no-store')
    await next()
    // Every change is recorded; reads only when the route asks for it (downloads).
    const note = c.get('audit') ?? (c.req.method === 'GET' ? undefined : { action: `${c.req.method} ${c.req.path}`, target: null })
    if (note) record(c, user, note.action, note.target, c.res.status, c.error ? failure(c.error) : c.res.ok ? null : `HTTP ${c.res.status}`)
  })

  app.post('/admin/password', audited('修改密码'), async c => {
    const input = await readJson(c)
    await auth.changePassword(c.get('user'), input.currentPassword, input.newPassword)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.body(null, 204)
  })

  // ---- users and operation records ----

  app.get('/admin/users', c => admin(c, auth.listUsers()))
  app.post('/admin/users', audited('新增用户', 'user'), async c => admin(c, await auth.createUser(await readJson(c)), 201))
  app.put('/admin/users/:username/password', audited('重置用户密码', 'user'), async c => {
    await auth.resetPassword(c.get('user'), c.req.param('username'), (await readJson(c)).password)
    return c.body(null, 204)
  })
  app.delete('/admin/users/:username', audited('删除用户', 'user'), c => {
    auth.deleteUser(c.get('user'), c.req.param('username'))
    return c.body(null, 204)
  })
  app.get('/admin/audit', c => admin(c, audit.list(c.req.query())))

  // ---- complete exports ----

  app.get('/admin/exports', c => admin(c, exports.list()))
  app.post('/admin/exports', audited('生成完整导出', 'export'), async c => admin(c, await exports.start(), 202))
  app.get('/admin/exports/:id', c => admin(c, exports.get(c.req.param('id'))))
  app.get('/admin/exports/:id/download', audited('下载完整导出', 'export'), async c => {
    const { job, stream } = await exports.download(c.req.param('id'))
    return c.body(stream, 200, { 'Content-Type': 'application/gzip', 'Content-Length': String(job.bytes),
      'Content-Disposition': `attachment; filename="${job.filename}"`, 'Cache-Control': 'private, no-store' })
  })
  app.delete('/admin/exports/:id', audited('删除完整导出', 'export'), async c => {
    await exports.remove(c.req.param('id'))
    return c.body(null, 204)
  })

  // ---- API keys ----

  app.get('/admin/keys', c => admin(c, auth.listKeys()))
  app.post('/admin/keys', audited('创建调用密钥', 'key'), async c => admin(c, auth.createKey(await readJson(c)), 201))
  app.put('/admin/keys/:id', audited('修改密钥授权', 'key'), async c => admin(c, auth.updateKey(id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/keys/:id', audited('吊销调用密钥', 'key'), c => {
    auth.deleteKey(id(c.req.param('id')))
    return c.body(null, 204)
  })

  // ---- data sources ----

  app.get('/admin/datasources', c => admin(c, sources.list()))
  app.post('/admin/datasources', audited('新增数据源', 'datasource'), async c => admin(c, sources.save(undefined, await readJson(c)), 201))
  app.put('/admin/datasources/:id', audited('修改数据源', 'datasource'), async c => admin(c, sources.save(id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/datasources/:id', audited('删除数据源', 'datasource'), c => {
    sources.remove(id(c.req.param('id')))
    return c.body(null, 204)
  })
  app.post('/admin/datasources/:id/test', audited('测试数据源', 'datasource'), async c => admin(c, await sources.test(id(c.req.param('id'))).catch(withDetail)))

  // ---- shared connections ----

  app.get('/admin/directory', c => admin(c, apis.directory.get()))
  app.put('/admin/directory', audited('修改人员目录配置'), async c => admin(c, apis.directory.save(await readJson(c))))
  app.post('/admin/directory/preview', audited('预览人员目录'), async c => admin(c, await apis.directory.preview(await readJson(c)).catch(withDetail)))
  app.post('/admin/directory/sync', audited('同步人员目录'), async c => admin(c, await apis.directory.sync().catch(withDetail)))
  app.get('/admin/directory/history', c => admin(c, apis.directory.history(c.req.query('before') === undefined ? undefined : id(c.req.query('before')))))
  const directoryPage = (c: Ctx) => integer({ page: Number(c.req.query('page') ?? 1) }, 'page', '页码', 1, 1_000_000)
  app.get('/admin/directory/members', c => admin(c, apis.directory.members((c.req.query('search') ?? '').slice(0, 200), directoryPage(c))))
  app.get('/admin/directory/options', c => admin(c, apis.directory.options()))
  app.get('/admin/directory/history/:id/candidate', c => admin(c, apis.directory.candidate(id(c.req.param('id')), directoryPage(c))))
  app.post('/admin/directory/history/:id/force', audited('强制覆盖人员目录'), c => admin(c, apis.directory.force(id(c.req.param('id')))))
  app.post('/admin/access/preview', audited('预览人员授权'), async c => {
    const input = await readJson(c)
    if (typeof input.staffNo !== 'string' || !input.staffNo.trim() || input.staffNo.length > 300) throw bad('请填写工号')
    return admin(c, apis.directory.decide(validatePolicy(input.policy), input.staffNo.trim()))
  })

  app.get('/admin/connections', c => admin(c, apis.connections.list()))
  app.get('/admin/connections/:id', c => admin(c, apis.connections.publicView(apis.connections.get(id(c.req.param('id'))))))
  app.post('/admin/connections', audited('新建连接', 'connection'), async c => admin(c, apis.connections.publicView(apis.connections.save(undefined, await readJson(c))), 201))
  app.put('/admin/connections/:id', audited('修改连接', 'connection'), async c => admin(c, apis.connections.publicView(apis.connections.save(id(c.req.param('id')), await readJson(c)))))
  app.delete('/admin/connections/:id', audited('删除连接', 'connection'), c => {
    apis.connections.remove(id(c.req.param('id')))
    return c.body(null, 204)
  })

  // ---- APIs ----

  app.get('/admin/projects', c => admin(c, apis.projects.list()))
  app.post('/admin/projects', audited('新建项目', 'project'), async c => admin(c, apis.projects.save(undefined, await readJson(c)), 201))
  app.put('/admin/projects/:id', audited('修改项目', 'project'), async c => admin(c, apis.projects.save(id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/projects/:id', audited('删除项目', 'project'), c => {
    apis.projects.remove(id(c.req.param('id')))
    return c.body(null, 204)
  })
  app.patch('/admin/projects/:id/apis', audited('调整项目接口', 'project'), async c => admin(c, apis.projects.changeMembers(id(c.req.param('id')), await readJson(c))))

  app.get('/admin/apis', c => admin(c, apis.list().map(api => ({ ...api, externalAuth: null, xingchen: null }))))
  app.post('/admin/apis', audited('新建接口', 'api'), async c => admin(c, apis.save(undefined, await readJson(c)), 201))
  /** Verify the edited identity configuration without requiring a data source or SQL. */
  app.post('/admin/external-auth/test', audited('测试身份验证'), async c => {
    const input = await readJson(c)
    const settings = input.connectionId != null
      ? apis.connections.auth(integer(input, 'connectionId', '身份服务连接', 1, Number.MAX_SAFE_INTEGER))
      : validateExternalAuth(input.externalAuth)
    await externalAuth.verify(settings, c.req.header(TEST_CREDENTIAL_HEADER), trace => c.set('externalAuthTrace', trace)).catch(error => {
      if (error instanceof HttpError && error.status === 401) throw bad(error.message)
      throw error
    })
    return admin(c, { externalAuthTrace: c.get('externalAuthTrace') })
  })
  /** Tests the configuration as currently edited, saved or not. */
  app.post('/admin/apis/test', audited('测试接口'), async c => {
    const input = await readJson(c)
    const api = body(input.api ?? null)
    const local = api.mode === 'MANUAL'
    // Names and routes may still be unfilled; validate the selected execution mode.
    const draft = apis.validate({
      ...api, enabled: false, name: 'draft', code: 'draft', path: '/open/draft', mode: local ? api.mode : api.mode === 'XINGCHEN' ? 'XINGCHEN' : 'REALTIME',
      accessPolicy: api.accessPolicy ?? { enabled: api.auth === 'EXTERNAL' },
      params: api.mode === 'REALTIME' || api.mode === 'XINGCHEN' ? api.params : [],
    })
    const started = performance.now()
    const identity = draft.auth === 'EXTERNAL' ? await externalAuth.verify(apis.identityConfig(draft), c.req.header(TEST_CREDENTIAL_HEADER),
      trace => c.set('externalAuthTrace', trace)).catch(error => {
      // A bad test token does not mean the administrator's own session has expired.
      if (error instanceof HttpError && error.status === 401) throw bad(error.message)
      throw error
    }) : undefined
    if (draft.auth === 'EXTERNAL') apis.directory.authorize(draft.accessPolicy, identity, null, value => c.set('authorization', value))
    if (local) return admin(c, { elapsedMs: Math.round(performance.now() - started), authorization: c.get('authorization'), externalAuthTrace: c.get('externalAuthTrace') })
    if (draft.mode === 'XINGCHEN') {
      const response = await xingchen.forward(draft, body(input.params ?? {}), identity, { signal: c.req.raw.signal, blocking: true })
      return admin(c, { elapsedMs: Math.round(performance.now() - started), response: parse(await response.text()),
        externalAuthTrace: c.get('externalAuthTrace'), authorization: c.get('authorization') })
    }
    const rows = await apis.realtime(draft, body(input.params ?? {}), { truncate: true, identity }).catch(withDetail)
    return admin(c, { elapsedMs: Math.round(performance.now() - started), count: rows.length, rows,
      authorization: c.get('authorization'), ...(c.get('externalAuthTrace') ? { externalAuthTrace: c.get('externalAuthTrace') } : {}) })
  })
  app.get('/admin/apis/:id', c => admin(c, apis.get(id(c.req.param('id')))))
  app.put('/admin/apis/:id', audited('修改接口', 'api'), async c => admin(c, apis.save(id(c.req.param('id')), await readJson(c))))
  app.delete('/admin/apis/:id', audited('删除接口', 'api'), c => {
    apis.remove(id(c.req.param('id')))
    return c.body(null, 204)
  })
  app.post('/admin/apis/:id/enable', audited('启用接口', 'api'), c => admin(c, apis.setEnabled(id(c.req.param('id')), true)))
  app.post('/admin/apis/:id/disable', audited('停用接口', 'api'), c => admin(c, apis.setEnabled(id(c.req.param('id')), false)))
  app.post('/admin/apis/:id/copy', audited('复制接口', 'api'), c => admin(c, apis.copy(id(c.req.param('id'))), 201))
  app.post('/admin/apis/:id/sync', audited('立即同步', 'api'), async c => admin(c, await apis.sync(id(c.req.param('id'))).catch(withDetail)))
  app.get('/admin/apis/:id/sync-history', c => {
    const before = c.req.query('before')
    if (before !== undefined && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1)) {
      throw bad('同步记录游标无效')
    }
    return admin(c, apis.syncHistory(id(c.req.param('id')), before === undefined ? undefined : Number(before)))
  })

  // ---- stored rows ----

  app.get('/admin/apis/:id/rows', async c => {
    const query = { page: Number(c.req.query('page') ?? 1), pageSize: Number(c.req.query('pageSize') ?? 50) }
    const page = integer(query, 'page', '页码', 1, 1_000_000)
    const pageSize = integer(query, 'pageSize', '每页条数', 1, 200)
    return admin(c, await apis.rows(id(c.req.param('id')), page, pageSize, c.req.query('search') ?? ''))
  })
  app.post('/admin/apis/:id/rows', audited('新增数据行', 'api'), async c => admin(c, apis.createRow(id(c.req.param('id')), await readJson(c)), 201))
  app.put('/admin/apis/:id/rows/:key', audited('修改数据行', 'api'), async c => {
    const input = await readJson(c)
    const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    return admin(c, apis.updateRow(id(c.req.param('id')), c.req.param('key'), version, body(input.data ?? null)))
  })
  app.delete('/admin/apis/:id/rows/:key', audited('删除数据行', 'api'), c => {
    const version = integer({ version: Number(c.req.query('version')) }, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    apis.deleteRow(id(c.req.param('id')), c.req.param('key'), version)
    return c.body(null, 204)
  })
  app.patch('/admin/apis/:id/rows/:key/remark', audited('修改行备注', 'api'), async c => {
    const input = await readJson(c)
    const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
    return admin(c, apis.updateRemark(id(c.req.param('id')), c.req.param('key'), version, input.remark))
  })
  app.post('/admin/apis/:id/rows/:key/move', audited('调整行顺序', 'api'), async c => {
    const position = integer(await readJson(c), 'position', '位置', 1, Number.MAX_SAFE_INTEGER)
    apis.moveRow(id(c.req.param('id')), c.req.param('key'), position)
    return c.body(null, 204)
  })
  app.delete('/admin/apis/:id/sort', audited('恢复默认排序', 'api'), c => {
    apis.resetSort(id(c.req.param('id')))
    return c.body(null, 204)
  })

  app.get('/admin/logs', c => admin(c, logs.list(c.req.query())))
  app.get('/admin/logs/stats', c => admin(c, logs.stats()))
  app.get('/admin/logs/:id/external-auth', c => admin(c, logs.externalAuthDetail(id(c.req.param('id')))))
  app.get('/admin/logs/:id/details', c => admin(c, logs.detail(id(c.req.param('id')))))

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
      logs.write({ requestId: c.get('requestId'), at: now(), apiId: null, mode: 'DATASKILL',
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
      logs.write({ requestId, at, apiId: api?.id ?? null, mode: api?.mode ?? null,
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
      const identity = api.auth === 'EXTERNAL'
        ? await externalAuth.verify(apis.identityConfig(api), api.externalAuth ? c.req.header(api.externalAuth.inputHeader) : undefined,
          trace => { externalAuthTrace = trace }, { redact: 'credentials' }) : undefined
      if (api.auth === 'EXTERNAL') {
        diagnostic.stage('authorization')
        apis.directory.authorize(api.accessPolicy, identity, api.version, value => { diagnostic.trace.authorization = value })
      }
      diagnostic.stage(api.mode === 'XINGCHEN' ? 'forward' : 'query')
      const input: JsonObject = api.method === 'GET' ? c.req.query() : await readJson(c)
      if (api.mode === 'XINGCHEN') {
        diagnostic.parameters(input)
        if (api.auth !== 'EXTERNAL') throw new HttpError(503, '星辰转发必须使用外部身份验证')
        const response = await xingchen.forward(api, input, identity, { signal: c.req.raw.signal,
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
      if (api.mode === 'REALTIME' && activeQueries >= config.maxConcurrentQueries) throw new HttpError(503, '服务繁忙，请稍后再试')
      activeQueries++
      let rows: Row[] | undefined
      let stored: OpenResult | undefined
      let total: number | undefined
      try {
        if (api.mode !== 'REALTIME') {
          stored = await apis.queryStored(api, paging.input, identity, paging.page, paging.pageSize)
          total = stored.total
        } else if (paging.page !== undefined && paging.pageSize !== undefined) {
          const result = await apis.queryPage(api, paging.input, paging.page, paging.pageSize, identity)
          rows = result.rows
          total = result.total
        } else {
          rows = await apis.query(api, paging.input, identity)
        }
      } finally {
        activeQueries--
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
      return stored ? sendRows(c, stored.chunks, stored.preview.map(row => parse(row)), meta) : sendRows(c, await rowChunks(rows!), rows!, meta)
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
