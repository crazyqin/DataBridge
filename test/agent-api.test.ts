import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Audit } from '../server/audit.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoV28 } from './legacy.ts'

const SECRET = 'synthetic-signing-secret'

/** An identity service that knows tokens by the staff number they contain: token-00123 is 00123; token-left-… has left. */
async function identityService() {
  let calls = 0
  const server = createServer((req, res) => {
    calls++
    const [, state, staff] = /^UAP token-(left-)?(\S+)$/.exec(String(req.headers.authorization)) ?? []
    res.writeHead(staff ? 200 : 401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(staff ? { code: 200, data: { state: state ? 'D' : 'A', staffCode: staff } } : { code: 401 }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/verify`, calls: () => calls,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
}

async function fixture(dir = mkdtempSync(join(tmpdir(), 'databridge-agent-'))) {
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const audit = new Audit(db), app = createApp({ config, db, auth, sources, apis, logs: new Logs(db), audit })
  await auth.bootstrap()
  const read = async (response: Response) => {
    const text = await response.text()
    return { status: response.status, json: text ? JSON.parse(text) : undefined }
  }
  async function session(username: string, password: string) {
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }), headers: { 'X-Requested-With': 'DataBridge' } })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return Object.assign(async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => read(await app.request(path, { method,
      body: body === undefined ? undefined : JSON.stringify(body), headers: { 'X-Requested-With': 'DataBridge', cookie, ...headers } })), { cookie })
  }
  /** A request an agent makes for the person with this staff number. */
  const agent = async (staffNo: string, method: string, path: string, body?: unknown, tenant?: string) => read(await app.request(`/agent/v1${path}`, { method,
    body: body === undefined ? undefined : JSON.stringify(body), headers: { 'X-Tele-Token': `token-${staffNo}`, ...(tenant ? { 'X-DataBridge-Tenant': tenant } : {}) } }))
  return { dir, config, db, auth, sources, apis, audit, app, session, agent, async close(keep = false) {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
    if (!keep) rmSync(dir, { recursive: true, force: true })
  } }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const uap = (url: string, extra: Record<string, unknown> = {}) => ({ name: 'UAP', kind: 'EXTERNAL_AUTH', shared: true, config: {
  url, method: 'GET', inputHeader: 'Authorization', inputPrefix: 'Bearer ', tokenLocation: 'header', tokenName: 'Authorization', tokenPrefix: 'UAP ',
  headers: { 'X-Client-Secret': SECRET }, successPath: 'code', successValue: 200, successConditions: [{ path: 'data.state', value: 'A' }],
  bindings: [{ name: '_auth_staff_code', path: 'data.staffCode', type: 'string' }, { name: '_auth_code', path: 'code', type: 'integer' }] }, ...extra })
const manual = (path: string, extra: Record<string, unknown> = {}) => ({ name: path, path, mode: 'MANUAL', auth: 'API_KEY', enabled: true,
  fields: [{ name: 'id', type: 'string' }], filters: ['id'], ...extra })
const datasource = { name: 'warehouse', host: 'db.internal.example', port: 5432, database: 'db', username: 'reader', password: 'synthetic-db-password' }

/** Agents admitted; admin is 00001; the default tenant and sales, whose member alice is 00123. */
async function ready(f: Fixture, url: string) {
  const admin = await f.session('admin', 'synthetic-admin-password')
  const connection = (await admin('POST', '/admin/connections', uap(url))).json
  assert.equal((await admin('PUT', '/admin/agent-settings', { enabled: true, authConnectionId: connection.id, staffBinding: '_auth_staff_code', version: 1 })).status, 200)
  assert.equal((await admin('PUT', '/admin/users/admin/staff-no', { staffNo: '00001' })).status, 200)
  const sales = (await admin('POST', '/admin/tenants', { code: 'sales', name: '销售' })).json.id as number
  assert.equal((await admin('POST', '/admin/users', { username: 'alice', staffNo: '00123', password: 'alice-password-1' })).status, 201)
  assert.equal((await admin('POST', '/admin/members', { username: 'alice', role: 'MEMBER' }, { 'X-DataBridge-Tenant': 'sales' })).status, 201)
  return { admin, connection, sales }
}
/** Every table a change could touch, to show that nothing did. */
const contents = (f: Fixture) => JSON.stringify(['api', 'api_row', 'api_row_filter', 'api_row_index', 'api_project', 'api_sequence', 'api_version', 'audit_log']
  .map(table => f.db.prepare(`SELECT * FROM ${table}`).all()))

test('upgrading from 2.7.0 binds nobody, admits no agents and keeps the current configuration of every API', async () => {
  const f = await fixture()
  try {
    f.db.prepare("INSERT INTO admin (username, password_hash, created_at, updated_at) VALUES ('00123', 'x', 'now', 'now')").run()
    const api = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/kept'))
    f.apis.setEnabled(DEFAULT_TENANT, api.id, false)
    const versions = f.db.prepare('SELECT version, config FROM api_version WHERE api_id = ? ORDER BY version').all(api.id)
    undoV28(f.db)
    f.db.exec('PRAGMA user_version = 30')
    const before = JSON.stringify(f.db.prepare('SELECT * FROM api').all())
    await f.close(true)
    const g = await fixture(f.dir)
    try {
      assert.equal(JSON.stringify(g.db.prepare('SELECT * FROM api').all()), before)
      assert.deepEqual(g.auth.listUsers().map(user => user.staffNo), [null, null], 'a username that looks like a staff number is not taken for one')
      assert.equal((await g.agent('00123', 'GET', '/me')).status, 503)
      const { items } = g.apis.versions.list(DEFAULT_TENANT, api.id)
      assert.deepEqual(items.map(({ version, action, changedBy }) => [version, action, changedBy]), [[2, 'BASELINE', null]])
      assert.equal(g.db.prepare('SELECT config FROM api_version').get()!.config, versions[1].config, 'the migration writes what the server writes')
    } finally { await g.close(true) }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('a credential acts as the account its staff number is bound to, and as nobody else', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin } = await ready(f, service.url)
    const me = await f.agent('00123', 'GET', '/me')
    assert.deepEqual(me.json, { username: 'alice', staffNo: '00123', platformAdmin: false, tenants: [{ code: 'sales', name: '销售', status: 'ACTIVE', role: 'MEMBER' }] })

    const records = () => f.audit.list(null, { limit: '1' }).items[0]
    // 123 is not 00123, and a username is never taken for a staff number.
    assert.equal((await admin('POST', '/admin/users', { username: '00777', password: 'other-password-1' })).status, 201)
    for (const staffNo of ['123', '00777', 'alice']) {
      const refused = await f.agent(staffNo, 'GET', '/me')
      assert.equal(refused.status, 403)
      assert.match(refused.json.message, new RegExp(`工号 ${staffNo} 没有绑定`))
      assert.deepEqual([records().channel, records().staffNo, records().ok], ['AGENT', staffNo, false])
    }
    const count = f.audit.list(null, {}).items.length
    assert.equal((await f.agent('left-00123', 'GET', '/me')).status, 401, 'someone who left')
    assert.equal((await f.app.request('/agent/v1/me', { headers: { 'X-Tele-Token': 'nonsense' } })).status, 401)
    assert.equal((await f.app.request('/agent/v1/me')).status, 401)
    assert.equal(f.audit.list(null, {}).items.length, count, 'without an identity nothing is recorded')

    // The two entrances do not accept each other's credentials.
    assert.equal((await f.app.request('/agent/v1/me', { headers: { cookie: admin.cookie } })).status, 401)
    assert.equal((await f.app.request('/admin/apis', { headers: { 'X-Tele-Token': 'token-00001' } })).status, 401)

    // Changes count from the next request.
    assert.equal((await admin('PUT', '/admin/users/alice/staff-no', { staffNo: null })).status, 200)
    assert.match(records().target!, /用户 alice · 清空/)
    assert.equal((await f.agent('00123', 'GET', '/me')).status, 403)
    assert.equal((await admin('PUT', '/admin/users/00777/staff-no', { staffNo: '00123' })).status, 200)
    assert.equal((await f.agent('00123', 'GET', '/me')).json.username, '00777')
    assert.equal((await admin('DELETE', '/admin/users/00777')).status, 204)
    assert.equal((await f.agent('00123', 'GET', '/me')).status, 403)
    const settings = (await admin('GET', '/admin/agent-settings')).json
    assert.equal((await admin('PUT', '/admin/agent-settings', { ...settings, enabled: false })).status, 200)
    assert.equal((await f.agent('00001', 'GET', '/me')).status, 503)
  } finally { await f.close(); await service.close() }
})

test('staff numbers are unique, kept as text, and only platform administrators change them', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin } = await ready(f, service.url)
    const taken = await admin('PUT', '/admin/users/admin/staff-no', { staffNo: '00123' })
    assert.equal(taken.status, 409)
    assert.match(taken.json.message, /已绑定账号「alice」/)
    assert.equal((await admin('PUT', '/admin/users/alice/staff-no', { staffNo: '00123' })).status, 200, 'saving the same number again')
    assert.equal((await admin('PUT', '/admin/users/alice/staff-no', { staffNo: '00 123' })).status, 400)
    assert.equal((await admin('PUT', '/admin/users/alice/staff-no', { staffNo: 123 })).status, 400)
    assert.equal((await admin('PUT', '/admin/users/nobody/staff-no', { staffNo: '9' })).status, 404)
    assert.throws(() => f.db.prepare("UPDATE admin SET staff_no = '00123' WHERE username = 'admin'").run(), /UNIQUE/)

    // A tenant administrator gives a new account its number, but changes nobody's.
    const inSales = { 'X-DataBridge-Tenant': 'sales' }
    assert.equal((await admin('POST', '/admin/members', { username: 'bob', password: 'bob-password-12', staffNo: '00200', role: 'ADMIN' }, inSales)).status, 201)
    const bob = await f.session('bob', 'bob-password-12')
    assert.equal((await bob('POST', '/admin/members', { username: 'carol', password: 'carol-password-1', staffNo: '00300', role: 'MEMBER' }, inSales)).json.staffNo, '00300')
    const duplicate = await bob('POST', '/admin/members', { username: 'dora', password: 'dora-password-12', staffNo: '00001', role: 'MEMBER' }, inSales)
    assert.equal(duplicate.status, 409)
    assert.doesNotMatch(duplicate.json.message, /admin/, 'whose number it is stays with the platform')
    assert.equal(f.auth.listUsers().some(user => user.username === 'dora'), false)
    assert.equal((await bob('PUT', '/admin/users/carol/staff-no', { staffNo: '1' })).status, 403)

    // An account whose username is a number in the directory gets it suggested, never set.
    f.db.prepare("INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (1, '00555', ?), (1, '00001', ?)").run(
      JSON.stringify({ staffNo: '00555', name: '测试甲' }), JSON.stringify({ staffNo: '00001', name: '测试乙' }))
    await admin('POST', '/admin/users', { username: '00555', password: 'other-password-1' })
    const users = Object.fromEntries((await admin('GET', '/admin/users')).json.map((user: { username: string }) => [user.username, user]))
    assert.deepEqual([users['00555'].staffNo, users['00555'].suggestedStaff], [null, { staffNo: '00555', name: '测试甲' }])
    assert.deepEqual([users.admin.staffName, users.admin.suggestedStaff], ['测试乙', null])
  } finally { await f.close(); await service.close() }
})

test('only a shared identity service can identify agents, and it is kept while it does', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin, connection, sales } = await ready(f, service.url)
    const settings = (await admin('GET', '/admin/agent-settings')).json
    assert.deepEqual(settings.connections, [{ id: connection.id, name: 'UAP', tenantName: '默认空间', staffBindings: ['_auth_staff_code'] }])
    // A tenant administrator could point an unshared one at a server that returns any staff number.
    const own = (await admin('POST', '/admin/connections', uap('https://evil.example.invalid', { name: 'own', shared: false }))).json
    const refused = await admin('PUT', '/admin/agent-settings', { ...settings, authConnectionId: own.id })
    assert.equal(refused.status, 400)
    assert.match(refused.json.message, /已共享/)
    assert.equal((await admin('PUT', '/admin/agent-settings', { ...settings, staffBinding: '_auth_code' })).status, 400, 'not a text field')
    assert.equal((await admin('PUT', '/admin/agent-settings', { ...settings, version: 1 })).status, 409)
    // The database is asked again at each call, whatever got it there.
    f.db.prepare('UPDATE agent_setting SET auth_connection_id = ?').run(own.id)
    assert.equal((await f.agent('00001', 'GET', '/me')).status, 503)
    f.db.prepare('UPDATE agent_setting SET auth_connection_id = ?').run(connection.id)

    const stored = (await admin('GET', `/admin/connections/${connection.id}`)).json
    for (const change of [{ shared: false }, { config: { ...stored.config, bindings: stored.config.bindings.slice(1) } }]) {
      const response = await admin('PUT', `/admin/connections/${connection.id}`, { ...stored, ...change })
      assert.equal(response.status, 409, JSON.stringify(response.json))
      assert.match(response.json.message, /Agent 管理/)
    }
    assert.match((await admin('DELETE', `/admin/connections/${connection.id}`)).json.message, /Agent 管理/)

    // The same for a service that belongs to another tenant: the tenant stays while it is used.
    const theirs = (await admin('POST', '/admin/connections', uap(service.url, { name: 'theirs' }), { 'X-DataBridge-Tenant': 'sales' })).json
    assert.equal((await admin('PUT', '/admin/agent-settings', { ...settings, authConnectionId: theirs.id })).status, 200)
    assert.equal((await f.agent('00001', 'GET', '/me')).status, 200)
    await admin('POST', `/admin/tenants/${sales}/disable`)
    assert.equal((await admin('DELETE', `/admin/tenants/${sales}`)).status, 409)

    const alice = await f.session('alice', 'alice-password-1')
    for (const [method, path] of [['GET', '/admin/agent-settings'], ['PUT', '/admin/agent-settings'], ['POST', '/admin/agent-settings/test']] as const) {
      assert.equal((await alice(method, path, method === 'GET' ? undefined : {})).status, 403)
    }
    const probe = (staffNo: string) => admin('POST', '/admin/agent-settings/test', { authConnectionId: connection.id, staffBinding: '_auth_staff_code' },
      { 'X-DataBridge-Test-Credential': `token-${staffNo}` })
    const found = await probe('00123')
    assert.deepEqual([found.json.staffNo, found.json.username, found.json.externalAuthTrace.ok], ['00123', 'alice', true])
    assert.equal(JSON.stringify(found.json).includes(SECRET), false)
    assert.equal((await probe('00999')).json.username, null)
    assert.equal((await probe('left-00123')).status, 400, 'a bad test token does not sign the administrator out')
  } finally { await f.close(); await service.close() }
})

test('an agent works in the tenants of its account, and says which when there are several', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin, sales } = await ready(f, service.url)
    const own = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/hq/list', { name: '总部名单' }))
    const theirs = f.apis.save(sales, undefined, manual('/open/sales/list', { name: '销售名单' }))
    const names = async (staffNo: string, tenant?: string, query = '') => {
      const { status, json } = await f.agent(staffNo, 'GET', `/apis${query}`, undefined, tenant)
      return status === 200 ? json.map((api: { name: string }) => api.name) : status
    }
    assert.deepEqual(await names('00123'), ['销售名单'], 'the only tenant needs no header')
    assert.equal(await names('00123', 'default'), 404)
    assert.equal((await f.agent('00123', 'GET', `/apis/${own.id}`)).status, 404)
    // A platform administrator reaches every tenant, as on the pages, but is asked which.
    const unnamed = await f.agent('00001', 'GET', '/apis')
    assert.equal(unnamed.status, 400)
    assert.match(unnamed.json.message, /default（默认空间）、sales（销售）/)
    assert.deepEqual(await names('00001', 'default'), ['总部名单'])
    assert.deepEqual(await names('00001', 'sales'), ['销售名单'])
    assert.deepEqual(await names('00001', 'sales', '?search=HQ'), [])
    assert.deepEqual(await names('00001', 'default', '?search=HQ/'), ['总部名单'])

    await admin('POST', `/admin/tenants/${sales}/disable`)
    assert.equal((await f.agent('00123', 'GET', '/apis')).status, 403)
    assert.equal(await names('00123', 'sales').then(value => Array.isArray(value)), true, 'a disabled tenant can still be read')
    assert.equal((await f.agent('00123', 'PATCH', `/apis/${theirs.id}?dryRun=true`, { version: 1, changes: { name: 'x' } }, 'sales')).status, 403)
  } finally { await f.close(); await service.close() }
})

test('agents see configurations without addresses, accounts or secrets', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { connection } = await ready(f, service.url)
    const source = f.sources.save(DEFAULT_TENANT, undefined, datasource)
    const project = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Orders' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: '我的订单', path: '/open/orders', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
      accessPolicy: { enabled: false }, datasourceId: source.id, sql: 'SELECT id FROM orders WHERE staff_no = :_auth_staff_code', projectIds: [project.id], enabled: true })
    const texts = []
    for (const path of ['/me', '/options', '/apis', `/apis/${api.id}`, `/apis/${api.id}/versions`, `/apis/${api.id}/versions/1`]) {
      const { status, json } = await f.agent('00001', 'GET', path, undefined, 'default')
      assert.equal(status, 200, path)
      texts.push(JSON.stringify(json))
    }
    const changed = await f.agent('00001', 'PATCH', `/apis/${api.id}?dryRun=true`, { version: 1, changes: { name: '订单' } }, 'default')
    for (const text of [...texts, JSON.stringify(changed.json)]) {
      for (const secret of [SECRET, service.url, 'db.internal.example', 'synthetic-db-password', 'reader']) assert.equal(text.includes(secret), false, secret)
    }
    const options = JSON.parse(texts[1])
    assert.deepEqual([options.pathPrefix, options.datasources, options.staffBinding], ['/open/', [{ id: source.id, name: 'warehouse', enabled: true }], '_auth_staff_code'])
    assert.deepEqual(options.identityConnections[0], { id: connection.id, name: 'UAP', default: true,
      parameters: [{ name: '_auth_staff_code', type: 'string' }, { name: '_auth_code', type: 'integer' }] })
    const shown = JSON.parse(texts[3])
    assert.deepEqual([shown.sql, shown.version, shown.editable, shown.projectIds], [api.sql, 1, true, [project.id]])
    assert.deepEqual((await f.agent('00001', 'GET', `/apis?projectId=${project.id}`, undefined, 'default')).json.length, 1)
    assert.equal((await f.agent('00001', 'GET', '/apis?projectId=999', undefined, 'default')).json.length, 0)
  } finally { await f.close(); await service.close() }
})

test('a dry run checks what a save would, reports the differences and changes nothing', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { connection } = await ready(f, service.url)
    const source = f.sources.save(DEFAULT_TENANT, undefined, datasource)
    const call = (method: string, path: string, body: unknown) => f.agent('00001', method, path, body, 'default')
    const orders = { mode: 'REALTIME', name: '订单', path: '/open/orders', accessPolicy: { enabled: false }, datasourceId: source.id, sql: 'SELECT id FROM orders' }
    const list = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/list'))
    f.apis.createRow(DEFAULT_TENANT, list.id, { id: 'not-a-number' })
    const before = contents(f)

    const created = await call('POST', '/apis?dryRun=true', orders)
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.deepEqual([created.json.api.id, created.json.api.code, created.json.api.enabled, created.json.api.auth, created.json.api.authConnectionId],
      [null, 'orders', false, 'EXTERNAL', connection.id])
    assert.match(created.json.warnings.join(), /任何持有效令牌的员工都能读到全部结果/)
    const personal = await call('POST', '/apis?dryRun=true', { ...orders, sql: 'SELECT id FROM orders WHERE staff_no = :_auth_staff_code', fields: [{ name: 'id', type: 'string' }] })
    assert.deepEqual(personal.json.warnings, ['REALTIME 模式不使用这些字段，已忽略：fields。'])

    const refusals: [unknown, RegExp][] = [
      [{ ...orders, enabled: true }, /一律先停用/], [{ ...orders, auth: 'PUBLIC' }, /只能在页面创建/], [{ ...orders, mode: 'SQL' }, /mode 必须是/],
      [{ ...orders, mode: 'XINGCHEN' }, /mode 必须是/], [{ ...orders, accessPolicy: undefined }, /写明谁能调用/], [{ ...orders, sqlText: 'x' }, /不支持的字段：sqlText/],
      [{ ...orders, sql: 'SELECT :missing' }, /未定义的参数 :missing/], [{ ...orders, path: '/open/sales/x' }, /其他租户的路径前缀/], [{ ...orders, datasourceId: 99 }, /./],
    ]
    for (const [body, message] of refusals) {
      const { status, json } = await call('POST', '/apis?dryRun=true', body)
      assert.ok(status >= 400 && status < 500, JSON.stringify(json))
      assert.match(json.message, message)
    }
    assert.equal((await call('POST', '/apis?dryRun=true', { ...orders, path: '/open/list', method: 'GET' })).status, 409, 'the path is taken')

    const patch = (changes: unknown, version = 1) => call('PATCH', `/apis/${list.id}?dryRun=true`, { version, changes })
    const renamed = await patch({ name: '名单', path: '/open/list2' })
    assert.deepEqual(renamed.json.changes, [{ field: 'name', before: '/open/list', after: '名单' }, { field: 'path', before: '/open/list', after: '/open/list2' }])
    assert.match(renamed.json.warnings.join(), /立即对调用方生效.*GET \/open\/list 变为 GET \/open\/list2/)
    assert.equal(renamed.json.api.version, 1)
    assert.equal((await patch({ name: 'x' }, 7)).status, 409)
    const unfit = await patch({ fields: [{ name: 'id', type: 'integer' }] })
    assert.equal(unfit.status, 409, 'stored rows are checked against the new fields')
    assert.match(unfit.json.message, /第 1 条记录/)
    for (const [changes, message] of [[{ auth: 'PUBLIC' }, /只能在页面修改：auth/], [{ accessPolicy: { enabled: false } }, /只能在页面修改/], [{ userAgents: [] }, /只能在页面修改/],
      [{ mode: 'SNAPSHOT' }, /不能修改数据模式/], [{ enabled: false }, /单独的操作/], [{ version: 2 }, /不支持的字段：version/], [{}, /没有要修改的字段/]] as [unknown, RegExp][]) {
      const { status, json } = await patch(changes)
      assert.equal(status, 400)
      assert.match(json.message, message)
    }
    assert.equal(contents(f), before)
    // A misspelt check must not save.
    for (const query of ['dryRun=1', 'dryRun=', 'dryRun=True']) assert.equal((await call('POST', `/apis?${query}`, orders)).status, 400, query)
    assert.equal(f.apis.list(DEFAULT_TENANT).length, 1)

    // The database is not left inside a transaction, and the ID rehearsed is still free.
    assert.equal(f.apis.save(DEFAULT_TENANT, undefined, manual('/open/next')).id, list.id + 1)

    const sql = f.apis.save(DEFAULT_TENANT, undefined, { mode: 'SQL', name: 'sql', path: '/open/sql', auth: 'EXTERNAL', authConnectionId: connection.id, datasourceId: source.id,
      accessPolicy: { enabled: true, staffBinding: '_auth_staff_code', allow: [{ staffNos: ['00001'] }] } })
    assert.equal((await call('GET', `/apis/${sql.id}`, undefined)).json.editable, false)
    const { version } = (await call('GET', `/apis/${sql.id}`, undefined)).json
    for (const [method, path, body] of [['PATCH', '', { version, changes: { name: 'x' } }], ['POST', '/enable', { version }], ['POST', '/restore', { version, to: 1 }],
      ['DELETE', `?version=${version}&confirm=${sql.code}`, undefined]] as const) {
      const { status, json } = await call(method, `/apis/${sql.id}${path}`, body)
      assert.deepEqual([status, json.message], [403, '自助 SQL 和星辰转发接口只能在页面修改'], method + path)
    }
    assert.equal((await call('POST', '/apis/test', { id: sql.id, params: { sql: 'SELECT 1' } })).status, 403)
    assert.equal(f.apis.get(DEFAULT_TENANT, sql.id).version, version)
  } finally { await f.close(); await service.close() }
})

test('an agent creates, changes, enables, stops and deletes an API, and is asked first where callers are affected', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { sales } = await ready(f, service.url)
    const call = (method: string, path: string, body?: unknown) => f.agent('00123', method, path, body)
    const records = () => f.db.prepare("SELECT action, target, ok, channel, staff_no AS staffNo, username FROM audit_log WHERE channel = 'AGENT' ORDER BY id").all() as Record<string, unknown>[]

    const created = await call('POST', '/apis', { mode: 'MANUAL', name: '名单', path: '/open/sales/list', auth: 'API_KEY', fields: [{ name: 'id', type: 'integer' }], filters: ['id'] })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    const { id, code } = created.json.api
    assert.deepEqual([created.json.dryRun, created.json.api.enabled, created.json.api.version, code], [false, false, 1, 'sales_list'])
    assert.deepEqual({ ...records()[0] }, { action: '新建接口', target: `接口 #${id}「名单」`, ok: 1, channel: 'AGENT', staffNo: '00123', username: 'alice' })
    assert.equal((await call('GET', `/apis/${id}/versions`)).json.items[0].channel, 'AGENT')

    // Disabled: nobody calls it, so moving it needs no confirmation.
    const renamed = await call('PATCH', `/apis/${id}`, { version: 1, changes: { path: '/open/sales/names' } })
    assert.deepEqual([renamed.status, renamed.json.api.version, renamed.json.api.path, renamed.json.impact], [200, 2, '/open/sales/names', undefined])
    assert.equal((await call('PATCH', `/apis/${id}`, { version: 1, changes: { name: 'x' } })).status, 409, 'someone changed it in between')
    assert.equal((await call('POST', `/apis/${id}/enable`, { version: 1 })).status, 409)
    assert.equal((await call('POST', `/apis/${id}/enable`, {})).status, 400)
    assert.equal((await call('POST', `/apis/${id}/enable`, { version: 2 })).json.api.enabled, true)
    assert.match((await call('POST', `/apis/${id}/enable`, { version: 3 })).json.message, /已经是启用/)

    // Calls of 30 days count; tests, older calls and other APIs' calls do not.
    const logged = (at: number, apiId = id, testBy: string | null = null) => f.db.prepare(`INSERT INTO request_log (tenant_id, request_id, at, api_id, mode, elapsed_ms, row_count, ok, test_by)
      VALUES (?, 'r', ?, ?, 'MANUAL', 1, 0, 1, ?)`).run(sales, new Date(Date.now() - at).toISOString(), apiId, testBy)
    f.db.prepare("UPDATE api SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id)
    f.db.prepare('UPDATE log_setting SET request_days = 365').run()
    logged(1000); logged(2 * 86_400_000); logged(31 * 86_400_000); logged(500, id, 'alice'); logged(500, id + 1)
    const last = f.db.prepare('SELECT max(at) AS at FROM request_log WHERE api_id = ? AND test_by IS NULL').get(id)!.at
    const count = records().length, impact = { enabled: true, days: 30, calls: 2, lastCallAt: last, keys: 0, storedRows: 0 }

    const move = { version: 3, changes: { path: '/open/sales/list' } }
    const asked = await call('PATCH', `/apis/${id}`, move)
    assert.deepEqual([asked.status, asked.json.code, asked.json.confirm, asked.json.impact], [409, 40913, code, impact])
    assert.deepEqual((await call('PATCH', `/apis/${id}?dryRun=true`, move)).json.impact, impact, 'a dry run tells beforehand')
    assert.equal((await call('PATCH', `/apis/${id}`, { ...move, confirm: 'yes' })).json.code, 40913)
    assert.equal(records().length, count, 'being asked is not an operation')
    const taken = f.apis.save(sales, undefined, manual('/open/sales/taken'))
    assert.match((await call('PATCH', `/apis/${id}`, { version: 3, changes: { path: '/open/sales/taken' } })).json.message, /相同路径/, 'nobody confirms what cannot be saved')
    assert.equal((await call('PATCH', `/apis/${id}`, { ...move, confirm: code })).json.api.path, '/open/sales/list')
    // Other changes of an enabled API are saved at once; what callers will notice is in the warnings.
    const narrowed = await call('PATCH', `/apis/${id}`, { version: 4, changes: { filters: [] } })
    assert.match(narrowed.json.warnings.join(), /立即对调用方生效.*不再接受参数 id/)

    assert.equal((await call('DELETE', `/apis/${id}?version=5&confirm=${code}`)).json.message, '请先停用接口，确认没有调用方受影响后再删除')
    assert.equal((await call('POST', `/apis/${id}/disable`, { version: 4, confirm: code })).status, 409)
    assert.deepEqual((await call('POST', `/apis/${id}/disable`, { version: 5 })).json.impact, impact)
    assert.equal((await call('POST', `/apis/${id}/disable`, { version: 5, confirm: code })).json.api.enabled, false)

    // Where nothing can be rehearsed, a dry run is refused rather than carried out.
    for (const [method, path, body] of [['POST', '/enable?dryRun=true', { version: 6 }], ['DELETE', `?version=6&confirm=${code}&dryRun=true`, undefined]] as const) {
      assert.match((await call(method, `/apis/${id}${path}`, body)).json.message, /不支持 dryRun/)
    }
    assert.deepEqual([f.apis.get(sales, id).version, f.apis.get(sales, id).enabled, records().at(-1)!.ok], [6, false, 0])

    // Rows people entered are theirs to delete.
    const row = f.apis.createRow(sales, id, { id: 1 })
    const kept = await call('DELETE', `/apis/${id}?version=6&confirm=${code}`)
    assert.deepEqual([kept.status, /1 行手工维护的数据/.test(kept.json.message)], [403, true])
    f.apis.deleteRow(sales, id, row.key, row.version)
    assert.equal((await call('DELETE', `/apis/${id}?confirm=${code}`)).status, 400)
    const unconfirmed = await call('DELETE', `/apis/${id}?version=6`)
    assert.deepEqual([unconfirmed.json.code, unconfirmed.json.impact.calls], [40913, 2])
    assert.deepEqual((await call('DELETE', `/apis/${id}?version=6&confirm=${code}`)).json, { id, deleted: true, lastVersion: 6 })
    assert.equal((await call('GET', `/apis/${id}`)).status, 404)
    assert.deepEqual(records().filter(entry => entry.ok).map(entry => entry.action), ['新建接口', '修改接口', '启用接口', '修改接口', '修改接口', '停用接口', '删除接口'])
    assert.equal(records().at(-1)!.target, `接口 #${id}「名单」`)

    // What was deleted can be made again from its versions.
    const versions = (await call('GET', `/apis/${id}/versions`)).json.items
    assert.deepEqual([versions[0].action, versions[0].channel, versions[0].changedBy], ['DELETE', 'AGENT', 'alice'])
    assert.deepEqual((await call('GET', `/apis/${id}/versions/6`)).json.config.fields, [{ name: 'id', type: 'integer', required: false }])
    assert.equal((await call('GET', `/apis/${taken.id + 99}/versions`)).status, 404)
    assert.equal((await f.agent('00001', 'GET', `/apis/${id}/versions`, undefined, 'default')).status, 404, 'only in its own tenant')
  } finally { await f.close(); await service.close() }
})

test('an agent changes the APIs its person owns, and an administrator\'s all of the tenant\'s', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin, sales } = await ready(f, service.url)
    const kept = f.apis.save(sales, undefined, manual('/open/sales/kept'))
    const alice = (method: string, path: string, body?: unknown) => f.agent('00123', method, path, body)
    const added = await alice('POST', '/apis', { mode: 'MANUAL', name: 'own', path: '/open/sales/own', auth: 'API_KEY', fields: [{ name: 'id', type: 'string' }] })
    assert.equal(added.status, 201, JSON.stringify(added.json))
    const own = added.json.api
    assert.deepEqual([own.owners, own.editable], [['alice'], true])
    assert.deepEqual((await alice('GET', '/apis')).json.map((api: { name: string; owners: string[]; editable: boolean }) => [api.name, api.owners, api.editable]).sort(),
      [['/open/sales/kept', [], false], ['own', ['alice'], true]])
    const before = contents(f)
    const refused = [await alice('PATCH', `/apis/${kept.id}?dryRun=true`, { version: 1, changes: { name: 'x' } }), await alice('PATCH', `/apis/${kept.id}`, { version: 1, changes: { name: 'x' } }),
      await alice('POST', `/apis/${kept.id}/enable`, { version: 1 }), await alice('POST', `/apis/${kept.id}/disable`, { version: 1 }),
      await alice('POST', `/apis/${kept.id}/restore`, { version: 1, to: 1 }), await alice('DELETE', `/apis/${kept.id}?version=1`)]
    assert.deepEqual(refused.map(item => item.status), refused.map(() => 403), JSON.stringify(refused))
    assert.ok(refused.every(item => /还没有负责人/.test(item.json.message)))
    assert.equal(JSON.stringify(JSON.parse(contents(f)).slice(0, -1)), JSON.stringify(JSON.parse(before).slice(0, -1)), 'only the operation records grew')

    // Named on the pages, she may; owners are not part of what an agent changes.
    assert.equal((await admin('PUT', `/admin/apis/${kept.id}/owners`, { owners: ['alice'], expected: [] }, { 'X-DataBridge-Tenant': 'sales' })).status, 200)
    assert.equal((await alice('PATCH', `/apis/${kept.id}?dryRun=true`, { version: 1, changes: { owners: ['alice', 'admin'] } })).status, 400)
    assert.equal((await alice('PATCH', `/apis/${kept.id}`, { version: 1, changes: { name: '名单' }, confirm: true })).status, 200)
    assert.equal((await f.agent('00001', 'PATCH', `/apis/${own.id}`, { version: own.version, changes: { name: 'by admin' }, confirm: true }, 'sales')).status, 200)
    assert.deepEqual(f.apis.get(sales, own.id).owners, ['alice'])
  } finally { await f.close(); await service.close() }
})

test('an agent writes request parameters as text only; those set on the pages keep their type', async () => {
  const f = await fixture(), service = await identityService()
  try {
    await ready(f, service.url)
    const source = f.sources.save(DEFAULT_TENANT, undefined, datasource)
    const call = (method: string, path: string, body: unknown) => f.agent('00001', method, path, body, 'default')
    const orders = { mode: 'REALTIME', name: '订单', path: '/open/orders', auth: 'API_KEY', datasourceId: source.id, sql: 'SELECT id FROM orders WHERE day >= :start::date' }
    for (const param of [{ name: 'start' }, { name: 'start', type: 'string' }]) {
      const { json } = await call('POST', '/apis?dryRun=true', { ...orders, params: [param] })
      assert.deepEqual(json.api?.params, [{ name: 'start', type: 'string', required: false }], JSON.stringify(json))
    }
    const refused = async (body: unknown, message: RegExp, path = '/apis?dryRun=true', method = 'POST') => {
      const { status, json } = await call(method, path, body)
      assert.equal(status, 400, JSON.stringify(json))
      assert.match(json.message, message)
    }
    await refused({ ...orders, params: [{ name: 'start', type: 'date' }] }, /只支持 string.*start.*::date/)
    await refused({ ...orders, params: [{ name: 'start', default: '2026-01-01' }] }, /params 中不支持的字段：default/)
    await refused({ ...orders, params: { start: 'date' } }, /params 必须是数组/)

    const typed = f.apis.save(DEFAULT_TENANT, undefined, { ...orders, path: '/open/typed', sql: 'SELECT id FROM orders WHERE id = :id', params: [{ name: 'id', type: 'integer', required: true }] })
    const path = `/apis/${typed.id}?dryRun=true`, sql = 'SELECT id FROM orders WHERE id = :id AND day >= :start::date'
    for (const id of [{ name: 'id', required: true }, { name: 'id', type: 'integer', required: true }]) {
      const { json } = await call('PATCH', path, { version: 1, changes: { sql, params: [id, { name: 'start' }] } })
      assert.deepEqual(json.api?.params, [typed.params[0], { name: 'start', type: 'string', required: false }], JSON.stringify(json))
    }
    await refused({ version: 1, changes: { sql, params: [{ name: 'id', type: 'decimal' }, { name: 'start' }] } }, /只支持 string/, path, 'PATCH')
    assert.deepEqual((await call('PATCH', path, { version: 1, changes: { name: 'x' } })).json.api.params, typed.params)
  } finally { await f.close(); await service.close() }
})

test('an agent says who may call a new API with rules that are understood in full', async () => {
  const f = await fixture(), service = await identityService()
  try {
    await ready(f, service.url)
    const call = (accessPolicy: unknown) => f.agent('00001', 'POST', '/apis?dryRun=true', { mode: 'MANUAL', name: 'n', path: '/open/n', fields: [{ name: 'id', type: 'string' }], accessPolicy }, 'default')
    // Any of these ignored would let in more people than was asked for.
    for (const [policy, message] of [
      [{ enabled: true, allow: [{ posts: ['经理'], level: ['M3'] }] }, /授权规则中不支持的字段：level/],
      [{ enabled: true, allow: [{ departments: [{ path: ['总部'], children: false }] }] }, /部门条件中不支持的字段：children/],
      [{ enabled: true, users: ['a'] }, /accessPolicy 中不支持的字段：users/],
      [{ enabled: false, allow: [{ staffNos: ['1'] }] }, /规则不生效/],
      [{ enabled: false, ruleSetId: 1 }, /规则不生效/],
      [{ enabled: true, allow: [{}] }, /至少填写一个条件/]] as [unknown, RegExp][]) {
      const { status, json } = await call(policy)
      assert.equal(status, 400)
      assert.match(json.message, message)
    }
    const policy = { enabled: true, allow: [{ departments: [{ path: ['总部', '市场部'] }] }, { posts: ['经理'], staffNos: ['00404'] }], deny: [{ employmentUnified: ['外包'] }] }
    assert.match((await call(policy)).json.warnings.join(), /人员目录还没有同步/)

    const person = (staffNo: string, department: string[], posts: string[]) => f.db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (1, ?, ?)')
      .run(staffNo, JSON.stringify({ staffNo, name: staffNo, department, employmentUnified: '正式', employmentLocal: null, posts }))
    person('00001', ['总部', '市场部', '一组'], ['经理']); person('00002', ['总部', '财务部'], ['会计'])
    f.db.prepare("INSERT INTO staff_directory (tenant_id, config, snapshot_version) VALUES (1, '{}', 1)").run()
    const { json } = await call(policy)
    assert.deepEqual([json.api.accessPolicy.staffBinding, json.api.accessPolicy.allow[0].departments], ['_auth_staff_code', [{ path: ['总部', '市场部'], descendants: true }]])
    assert.deepEqual(json.warnings, ['人员目录中没有：工号 00404；用工方式（统一） 外包。这些条件目前不会匹配任何人，请核对。'])
    // A rule set and rules of the API's own together, of which none is dropped; only the API's own are checked against the directory.
    const set = f.apis.ruleSets.save(1, undefined, { name: '共享', allow: [{ posts: ['不存在的岗位'] }] }, { username: 'admin', admin: true })
    const both = (await call({ enabled: true, ruleSetId: set.id, allow: [{ staffNos: ['00404'] }] })).json
    assert.deepEqual([both.api.accessPolicy.ruleSetId, both.api.accessPolicy.allow[0].staffNos], [set.id, ['00404']])
    assert.deepEqual(both.warnings, ['人员目录中没有：工号 00404。这些条件目前不会匹配任何人，请核对。'])
    assert.deepEqual((await call({ enabled: true, ruleSetId: set.id })).json.warnings, [])

    const found = async (search: string) => (await f.agent('00001', 'GET', `/directory?search=${encodeURIComponent(search)}`, undefined, 'default')).json
    assert.deepEqual(await found('市场'), { departments: [['总部', '市场部'], ['总部', '市场部', '一组']], employmentUnified: [], employmentLocal: [], posts: [], more: [] })
    assert.deepEqual((await found('')).posts, ['会计', '经理'])
  } finally { await f.close(); await service.close() }
})

test('an agent puts an earlier version back, except who may call the API', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin } = await ready(f, service.url)
    const call = (method: string, path: string, body?: unknown) => f.agent('00001', method, path, body, 'default')
    const project = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'P' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/list', { name: '甲', enabled: false }))
    const update = async (changes: Record<string, unknown>) => {
      const current = (await admin('GET', `/admin/apis/${api.id}`)).json
      assert.equal((await admin('PUT', `/admin/apis/${api.id}`, { ...current, ...changes })).status, 200)
    }
    await update({ name: '乙', maxRows: 5, projectIds: [project.id] })
    await admin('POST', `/admin/apis/${api.id}/enable`)

    const restore = (body: unknown, query = '') => call('POST', `/apis/${api.id}/restore${query}`, body)
    const shown = await restore({ version: 3, to: 1 }, '?dryRun=true')
    assert.deepEqual(shown.json.changes.map((change: { field: string }) => change.field), ['name', 'maxRows'])
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).version, 3)
    const restored = (await restore({ version: 3, to: 1 })).json.api
    assert.deepEqual([restored.name, restored.maxRows, restored.enabled, restored.projectIds, restored.version], ['甲', 10_000, true, [project.id], 4], 'still enabled, still in its project')
    assert.deepEqual({ ...f.apis.versions.list(DEFAULT_TENANT, api.id).items[0], changedAt: '' }, { version: 4, action: 'RESTORE', channel: 'AGENT', changedBy: 'admin', changedAt: '' })
    assert.equal((await restore({ version: 3, to: 1 })).status, 409)
    assert.equal((await restore({ version: 4, to: 99 })).status, 404)
    assert.match((await restore({ version: 4, to: 1 })).json.message, /与当前配置相同/)

    // The address is part of a version; callers of the current one are asked about first.
    await update({ path: '/open/moved' })
    assert.deepEqual([(await restore({ version: 5, to: 4 })).json.code, (await restore({ version: 5, to: 4, confirm: api.code })).json.api.path], [40913, '/open/list'])
    // Version 1 needed a key; bringing that back, or away from it, is a matter for the pages.
    await update({ auth: 'PUBLIC' })
    assert.match((await restore({ version: 7, to: 1 })).json.message, /访问方式或人员授权与现在不同/)
    await update({ auth: 'API_KEY', userAgents: ['curl/*'] })
    assert.equal((await restore({ version: 8, to: 6 })).status, 403)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).version, 8)
  } finally { await f.close(); await service.close() }
})

const PG_URL = process.env.TEST_PG_URL
test('a trial run shows at most 20 rows as the owner may see them, and only its own service gets the credential', { skip: !PG_URL && 'needs TEST_PG_URL' }, async () => {
  const f = await fixture(), service = await identityService(), other = await identityService()
  try {
    const { admin, sales } = await ready(f, service.url)
    const { hostname, port, pathname, username, password } = new URL(PG_URL!)
    const source = f.sources.save(sales, undefined, { name: 'pg', host: hostname, port: Number(port), database: pathname.slice(1), username, password: password || 'x' })
    const run = async (body: unknown) => f.agent('00123', 'POST', '/apis/test', body)
    const numbers = { mode: 'REALTIME', name: '数字', path: '/open/sales/numbers', auth: 'API_KEY', datasourceId: source.id,
      sql: "SELECT n, date '2026-01-01' + n AS day FROM generate_series(1, 50) n WHERE (:since IS NULL OR date '2026-01-01' + n >= :since::date) AND n <= :max::int ORDER BY n",
      params: [{ name: 'since' }, { name: 'max', required: true }] }
    const all = await run({ changes: numbers, params: { max: '50' } })
    assert.equal(all.status, 200, JSON.stringify(all.json))
    assert.deepEqual([all.json.count, all.json.more, all.json.rows.length, all.json.rows[0]], [20, true, 20, { n: 1, day: '2026-01-02' }])
    const record = f.db.prepare('SELECT action, target, ok FROM audit_log ORDER BY id DESC LIMIT 1').get()!
    assert.deepEqual([record.action, record.ok], ['试运行接口', 1])
    assert.ok(String(record.target).startsWith('未保存的接口 · SQL：SELECT n, date'))
    assert.equal(f.apis.list(sales).length, 0)

    const api = (await f.agent('00123', 'POST', '/apis', numbers)).json.api
    const since = await run({ id: api.id, params: { max: '50', since: '2026-02-18' } })
    assert.deepEqual([since.json.count, since.json.more], [3, false])
    assert.equal((await run({ id: api.id, changes: { maxRows: 2 }, params: { max: '50' } })).json.count, 2, 'with changes that are not saved')
    assert.equal(f.apis.get(sales, api.id).version, 1)
    assert.match((await run({ id: api.id })).json.message, /缺少参数 max/)

    // Text that does not convert is the caller's mistake, for agents and for callers of the API alike.
    const wrong = await run({ id: api.id, params: { max: '50', since: '去年' } })
    assert.equal(wrong.status, 400)
    assert.match(wrong.json.message, /^参数 since 的值无效.*22007/)
    f.apis.setEnabled(sales, api.id, true)
    const key = (await admin('POST', '/admin/keys', { name: 'k', apiIds: [api.id] }, { 'X-DataBridge-Tenant': 'sales' })).json
    const open = async (query: string) => {
      const response = await f.app.request(`/open/sales/numbers?${query}`, { headers: { 'X-API-Key': key.key ?? key.secret } })
      return [response.status, (await response.json()).message]
    }
    assert.deepEqual(await open('max=5'), [200, 'success'])
    assert.deepEqual(await open('max=many'), [400, '参数 max 的值无效，无法转换为所需的类型'])
    assert.deepEqual(await open('max=99999999999'), [400, '参数 max 的值无效，无法转换为所需的类型'])
    assert.deepEqual(await open('max=5&since=2026-13-01'), [400, '参数 since 的值无效，无法转换为所需的类型'])
    assert.deepEqual(await open('max=5&since='), [400, '参数 since 的值无效，无法转换为所需的类型'])
    // Stored data that does not convert is the source's.
    f.apis.save(sales, api.id, { ...f.apis.get(sales, api.id), sql: "SELECT 'bad'::text::date AS d WHERE :max <> ''", params: [{ name: 'max', type: 'string' }] } as never)
    assert.deepEqual(await open('max=5'), [502, '数据源查询失败'])
    assert.match((await run({ changes: { ...numbers, sql: 'SELECT missing_column', params: [] } })).json.message, /42703/, 'the database says what is wrong with the SQL')

    // As the owner may see it: identity parameters are the owner's, and the rules decide about the owner.
    const mine = { ...numbers, auth: 'EXTERNAL', accessPolicy: { enabled: false }, sql: 'SELECT :_auth_staff_code AS me', params: [] }
    assert.deepEqual((await run({ changes: mine })).json.rows, [{ me: '00123' }])
    f.db.prepare("INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (?, '00123', ?)").run(sales,
      JSON.stringify({ staffNo: '00123', name: '甲', department: [], employmentUnified: null, employmentLocal: null, posts: [] }))
    f.db.prepare("INSERT INTO staff_directory (tenant_id, config, snapshot_version) VALUES (?, '{}', 1)").run(sales)
    const notMine = await run({ changes: { ...mine, accessPolicy: { enabled: true, allow: [{ staffNos: ['00999'] }] } } })
    assert.deepEqual([notMine.status, notMine.json.message], [403, '试运行按你本人的权限执行，你不在这个接口的允许范围内（未命中允许规则）'])
    const elsewhere = (await admin('POST', '/admin/connections', uap(other.url, { name: 'other' }), { 'X-DataBridge-Tenant': 'sales' })).json
    const refused = await run({ changes: { ...mine, authConnectionId: elsewhere.id } })
    assert.deepEqual([refused.status, other.calls()], [403, 0])

    // A synced API's SQL runs without being synced; a manual API has none.
    const synced = await run({ changes: { mode: 'SNAPSHOT', name: 's', path: '/open/sales/s', auth: 'API_KEY', datasourceId: source.id, sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 6 * * *' } })
    assert.deepEqual(synced.json.rows, [{ id: 1 }])
    assert.equal((await run({ changes: { mode: 'MANUAL', name: 'm', path: '/open/sales/m', auth: 'API_KEY', fields: [{ name: 'id', type: 'string' }] } })).status, 400)

    // The tenant's query slots are shared with its calls.
    f.db.prepare('UPDATE tenant SET max_concurrent_queries = 1 WHERE id = ?').run(sales)
    const slow = { changes: { ...numbers, sql: 'SELECT pg_sleep(0.5)::text AS s', params: [] } }
    assert.deepEqual((await Promise.all([run(slow), run(slow)])).map(response => response.status).sort(), [200, 503])
  } finally { await f.close(); await service.close(); await other.close() }
})

test('every change of an API is kept as a version with who made it, and stays after the API is deleted', async () => {
  const f = await fixture(), service = await identityService()
  try {
    const { admin, sales } = await ready(f, service.url)
    const inSales = { 'X-DataBridge-Tenant': 'sales' }
    const api = (await admin('POST', '/admin/apis', manual('/open/sales/list', { enabled: false }), inSales)).json
    await admin('PUT', `/admin/apis/${api.id}`, { ...api, name: '名单' }, inSales)
    await admin('POST', `/admin/apis/${api.id}/enable`, undefined, inSales)
    await admin('POST', `/admin/apis/${api.id}/disable`, undefined, inSales)
    const copy = (await admin('POST', `/admin/apis/${api.id}/copy`, undefined, inSales)).json
    const listed = (await f.agent('00123', 'GET', `/apis/${api.id}/versions`)).json
    assert.deepEqual(listed.items.map((item: Record<string, unknown>) => [item.version, item.action, item.channel, item.changedBy]),
      [[4, 'DISABLE', 'WEB', 'admin'], [3, 'ENABLE', 'WEB', 'admin'], [2, 'UPDATE', 'WEB', 'admin'], [1, 'CREATE', 'WEB', 'admin']])
    const page = (await f.agent('00123', 'GET', `/apis/${api.id}/versions?limit=3`)).json
    assert.equal(page.nextBefore, 2)
    assert.deepEqual((await f.agent('00123', 'GET', `/apis/${api.id}/versions?before=2`)).json.items.length, 1)
    assert.deepEqual([1, 2].map(version => f.apis.versions.get(sales, api.id, version).config.name), ['/open/sales/list', '名单'])
    assert.equal((await f.agent('00123', 'GET', `/apis/${api.id}/versions/9`)).status, 404)
    assert.deepEqual(f.apis.versions.list(sales, copy.id).items.map(item => item.action), ['CREATE'])

    assert.equal((await admin('DELETE', `/admin/apis/${api.id}`, undefined, inSales)).status, 204)
    assert.equal(f.apis.versions.list(sales, api.id).items[0].action, 'DELETE')
    assert.equal(f.apis.versions.list(DEFAULT_TENANT, api.id).items.length, 0, 'another tenant sees none of it')
    assert.throws(() => f.db.prepare("UPDATE api_version SET config = '{}'").run(), /read-only/)
    assert.throws(() => f.db.prepare('DELETE FROM api_version').run(), /read-only/)

    f.apis.setTenantStatus(sales, 'DISABLED')
    await f.apis.deleteTenant(sales)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM api_version WHERE tenant_id = ?').get(sales)!.n, 0)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM tenant WHERE id = ?').get(sales)!.n, 0)
  } finally { await f.close(); await service.close() }
})

const SCRIPT = join(import.meta.dirname, '../skills/databridge-admin/scripts/databridge.py')
const noScript = !existsSync(SCRIPT) ? 'the Skill is not part of this build' : spawnSync('python3', ['--version']).status !== 0 ? 'needs python3' : false

test('the Skill script manages APIs, asks for confirmation and reports failures without showing the credential', { skip: noScript }, async () => {
  const f = await fixture(), service = await identityService()
  const server = serve({ fetch: f.app.fetch, port: 0, hostname: '127.0.0.1' })
  try {
    await new Promise<void>(resolve => server.listening ? resolve() : server.once('listening', () => resolve()))
    const { sales } = await ready(f, service.url)
    const api = f.apis.save(sales, undefined, manual('/open/sales/list', { name: '名单' }))
    f.apis.owners.add(api.id, 'alice')
    const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; out: string; err: string }>(resolve => {
      execFile('python3', ['-I', SCRIPT, ...args], { env: { PATH: process.env.PATH, DATABRIDGE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
        X_TELE_TOKEN: 'token-00123', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env } }, (error, out, err) => {
        assert.equal((out + err).includes(env.X_TELE_TOKEN || 'token-00123'), false)
        resolve({ code: error ? Number(error.code) : 0, out, err })
      })
    })
    const file = (value: unknown) => { const path = join(f.dir, 'input.json'); writeFileSync(path, JSON.stringify(value)); return path }
    assert.equal(JSON.parse((await run(['me'])).out).username, 'alice')
    assert.equal(JSON.parse((await run(['list', '--search', '名单'])).out)[0].id, api.id)
    assert.equal(JSON.parse((await run(['get', String(api.id)])).out).path, '/open/sales/list')
    assert.equal(JSON.parse((await run(['versions', String(api.id), '1'])).out).config.name, '名单')
    assert.equal(JSON.parse((await run(['--tenant', 'sales', 'options'])).out).pathPrefix, '/open/sales/')
    assert.equal(JSON.parse((await run(['check-change', String(api.id), '1', file({ name: '新名单' })])).out).changes[0].after, '新名单')
    const created = await run(['check-new', file({ mode: 'MANUAL', name: 'n', path: '/open/sales/new', auth: 'API_KEY', fields: [{ name: 'id', type: 'string' }] })])
    assert.equal(JSON.parse(created.out).api.code, 'sales_new')
    assert.equal(f.apis.list(sales).length, 1)

    const saved = async (...args: string[]) => {
      const { code, out, err } = await run(args)
      assert.equal(code, 0, err)
      return JSON.parse(out)
    }
    const added = (await saved('create', file({ mode: 'MANUAL', name: 'n', path: '/open/sales/new', auth: 'API_KEY', fields: [{ name: 'id', type: 'string' }] }))).api
    const target = String(added.id)
    assert.equal((await saved('change', target, '1', file({ name: '新名单' }))).api.name, '新名单')
    assert.equal((await saved('check-restore', target, '2', '1')).dryRun, true)
    assert.equal((await saved('restore', target, '2', '1')).api.name, 'n')
    assert.equal((await saved('enable', target, '3')).api.enabled, true)
    const asked = await run(['disable', target, '4'])
    assert.equal(asked.code, 3)
    assert.deepEqual([JSON.parse(asked.out).confirm, JSON.parse(asked.out).impact.calls], ['sales_new', 0])
    assert.match(asked.err, /还没有执行.*--confirm sales_new/)
    assert.equal((await saved('disable', target, '4', '--confirm', 'sales_new')).api.enabled, false)
    assert.equal((await run(['delete', target, '5'])).code, 3)
    assert.equal((await saved('delete', target, '5', '--confirm', 'sales_new')).deleted, true)
    assert.equal((await saved('versions', target)).items.length, 6)
    assert.deepEqual((await saved('directory', '--search', '市场')).departments, [])
    assert.match((await run(['test', String(api.id)])).err, /HTTP 400：手工维护接口没有 SQL/)
    assert.match((await run(['test-new', file({ mode: 'REALTIME', auth: 'API_KEY', sql: 'SELECT 1', datasourceId: 9 }), '--params', file({ a: '1' })])).err, /HTTP 400/)

    const refused = await run(['--tenant', 'default', 'list'])
    assert.deepEqual([refused.code, refused.out], [1, ''])
    assert.match(refused.err, /HTTP 404：租户不存在或没有访问权限（request_id：[\w-]{36}）/)
    assert.match((await run(['me'], { X_TELE_TOKEN: 'expired' })).err, /HTTP 401.*\n身份令牌无效或已过期/)
    assert.match((await run(['me'], { X_TELE_TOKEN: '' })).err, /X_TELE_TOKEN 为空/)
    const nowhere = { DATABRIDGE_URL: 'http://127.0.0.1:1' }
    assert.match((await run(['create', file({})], nowhere)).err, /不要直接重试/)
    assert.doesNotMatch((await run(['check-new', file({})], nowhere)).err, /不要直接重试/)
  } finally { server.close(); await f.close(); await service.close() }
})
