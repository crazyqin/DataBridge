import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sm2 } from 'sm-crypto-v2'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Audit } from '../server/audit.ts'
import { Auth } from '../server/auth.ts'
import { encrypt, loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoTenants } from './legacy.ts'

// Needs a disposable PostgreSQL only for the realtime query limit, e.g. TEST_PG_URL=postgres://postgres:x@127.0.0.1:5432/postgres.
const PG_URL = process.env.TEST_PG_URL

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-tenants-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db), audit = new Audit(db), app = createApp({ config, db, auth, sources, apis, logs, audit })

  /** A signed-in browser: calls carry its session and, when given, the tenant header. */
  async function session(username: string, password: string) {
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    assert.equal(login.status, 200, await login.clone().text())
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return async (method: string, path: string, body?: unknown, tenant?: string) => {
      const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
        'X-Requested-With': 'DataBridge', cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(tenant ? { 'X-DataBridge-Tenant': tenant } : {}) } })
      const text = await response.text()
      return { status: response.status, json: text ? JSON.parse(text) : undefined }
    }
  }
  const open = async (path: string, headers: Record<string, string> = {}) => {
    const response = await app.request(path, { headers })
    return { status: response.status, json: await response.json() }
  }
  return { config, db, auth, sources, apis, logs, audit, app, session, open, async close() {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}

const manual = (path: string, extra: Record<string, unknown> = {}) => ({ name: path, code: path.slice(6).replaceAll(/[/-]/g, '_'), path,
  mode: 'MANUAL', auth: 'PUBLIC', enabled: true, fields: [{ name: 'id', type: 'string' }], filters: ['id'], ...extra })
const datasource = { name: 'warehouse', host: '127.0.0.1', port: 5432, database: 'db', username: 'reader', password: 'synthetic-password' }

/** Two tenants: the default one administered by admin, and sales administered by bob. */
async function twoTenants(f: ReturnType<typeof fixture>) {
  await f.auth.bootstrap()
  const admin = await f.session('admin', 'synthetic-admin-password')
  assert.equal((await admin('POST', '/admin/users', { username: 'bob', password: 'bob-password-12' })).status, 201)
  const created = await admin('POST', '/admin/tenants', { code: 'sales', name: '销售', adminUsername: 'bob' })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  const bob = await f.session('bob', 'bob-password-12')
  return { admin, bob, sales: created.json.id as number }
}

test('upgrading a v1.10.0 database puts everything in the default tenant and keeps paths, IDs and keys working', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    f.db.prepare("INSERT INTO admin (username, password_hash, created_at, updated_at) VALUES ('carol', 'x', 'now', 'now')").run()
    const source = f.sources.save(DEFAULT_TENANT, undefined, datasource)
    const project = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Contacts' })
    f.apis.projects.remove(DEFAULT_TENANT, f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Removed' }).id)
    const api = f.apis.save(DEFAULT_TENANT, undefined, { ...manual('/open/legacy'), auth: 'API_KEY', projectIds: [project.id] })
    f.apis.createRow(DEFAULT_TENANT, api.id, { id: 'kept' })
    const key = f.auth.createKey(DEFAULT_TENANT, { name: 'CRM', apiIds: [api.id] })
    for (const [apiId, path] of [[api.id, '/open/legacy'], [null, '/open/probe']] as const) {
      f.logs.write({ tenantId: DEFAULT_TENANT, requestId: path, at: new Date().toISOString(), apiId, mode: null, elapsedMs: 1, rowCount: 0, ok: true, error: null,
        requestTrace: { method: 'GET', path } as never })
    }
    undoTenants(f.db)
    await f.apis.close(); await f.sources.closeAll(); f.db.close()

    const db = openDb(f.config.dbFile)
    const sources = new Sources(db, f.config), apis = new Apis(db, sources, f.config), auth = new Auth(db, f.config)
    const app = createApp({ config: f.config, db, auth, sources, apis, logs: new Logs(db) })
    try {
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      assert.deepEqual(apis.tenants.list().map(({ id, code, status, apiCount, memberCount }) => ({ id, code, status, apiCount, memberCount })),
        [{ id: DEFAULT_TENANT, code: 'default', status: 'ACTIVE', apiCount: 1, memberCount: 2 }])
      // Everyone had the same rights before, so nobody loses any.
      assert.deepEqual(auth.listUsers().map(user => [user.username, user.platformAdmin, user.tenants.map(t => t.role)]),
        [['admin', true, ['ADMIN']], ['carol', true, ['ADMIN']]])
      assert.equal(sources.get(DEFAULT_TENANT, source.id).name, 'warehouse')
      assert.deepEqual(apis.get(DEFAULT_TENANT, api.id).projectIds, [project.id])
      assert.deepEqual((await apis.rows(DEFAULT_TENANT, api.id, 1, 10)).items[0].data, { id: 'kept' })
      assert.equal((await app.request('/open/legacy', { headers: { 'X-API-Key': key.key } })).status, 200)
      // Calls that matched no API belong to no tenant.
      assert.deepEqual(db.prepare("SELECT path, tenant_id AS tenantId FROM request_log WHERE request_id LIKE '/open/%' ORDER BY id").all().map(row => ({ ...row })),
        [{ path: '/open/legacy', tenantId: DEFAULT_TENANT }, { path: '/open/probe', tenantId: null }])
      // The IDs of deleted projects are not handed out again.
      assert.ok(apis.projects.save(DEFAULT_TENANT, undefined, { name: 'New' }).id > project.id + 1)
    } finally {
      apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
    }
  } finally {
    rmSync(f.config.dataDir, { recursive: true, force: true })
  }
})

test('a tenant sees and reaches only its own resources; other IDs are reported missing', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    // The default tenant's resources, created by the platform administrator.
    const source = (await admin('POST', '/admin/datasources', datasource)).json
    const connection = (await admin('POST', '/admin/connections', { name: 'platform', kind: 'XINGCHEN', config: { baseUrl: 'https://agent.example.invalid/v1' } })).json
    const project = (await admin('POST', '/admin/projects', { name: 'Contacts' })).json
    const ruleSet = (await admin('POST', '/admin/access-rule-sets', { name: '运营部', allow: [{ staffNos: ['0001'] }] })).json
    const api = (await admin('POST', '/admin/apis', { ...manual('/open/contacts'), auth: 'API_KEY' })).json
    const key = (await admin('POST', '/admin/keys', { name: 'CRM', apiIds: [api.id] })).json
    assert.equal((await admin('POST', `/admin/apis/${api.id}/rows`, { id: 'secret-row' })).status, 201)

    // bob belongs to sales only.
    assert.equal((await bob('GET', '/admin/apis')).status, 404, 'no header means the default tenant, which bob is not in')
    assert.equal((await bob('GET', '/admin/apis', undefined, 'nonexistent')).status, 404)
    const s = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    for (const path of ['/admin/apis', '/admin/datasources', '/admin/connections', '/admin/projects', '/admin/access-rule-sets', '/admin/access-rule-sets/history', '/admin/keys']) {
      assert.deepEqual((await s('GET', path)).json, [], path)
    }
    const missing = [
      ['GET', `/admin/apis/${api.id}`], ['PUT', `/admin/apis/${api.id}`, { ...api }], ['DELETE', `/admin/apis/${api.id}`],
      ['POST', `/admin/apis/${api.id}/disable`], ['POST', `/admin/apis/${api.id}/copy`], ['GET', `/admin/apis/${api.id}/rows`],
      ['POST', `/admin/apis/${api.id}/rows`, { id: 'x' }], ['GET', `/admin/apis/${api.id}/sync-history`],
      ['PUT', `/admin/datasources/${source.id}`, { ...datasource, version: source.version }], ['DELETE', `/admin/datasources/${source.id}`],
      ['POST', `/admin/datasources/${source.id}/test`],
      ['GET', `/admin/connections/${connection.id}`], ['DELETE', `/admin/connections/${connection.id}`],
      ['PUT', `/admin/projects/${project.id}`, { name: 'x', version: project.version }], ['DELETE', `/admin/projects/${project.id}`],
      ['PUT', `/admin/keys/${key.id}`, { name: 'x', apiIds: [], version: key.version }], ['DELETE', `/admin/keys/${key.id}`],
      ['GET', `/admin/access-rule-sets/${ruleSet.id}`], ['DELETE', `/admin/access-rule-sets/${ruleSet.id}`],
      ['PUT', `/admin/access-rule-sets/${ruleSet.id}`, { name: 'x', allow: [{ posts: ['x'] }], version: ruleSet.version }],
      ['POST', '/admin/access/preview', { policy: { enabled: true, ruleSetId: ruleSet.id }, staffNo: '0001' }],
      // The versions of another tenant's set, as kept: neither readable nor restorable.
      ['GET', `/admin/access-rule-sets/${ruleSet.id}/versions`], ['GET', `/admin/access-rule-sets/${ruleSet.id}/versions/1`],
      ['POST', `/admin/access-rule-sets/${ruleSet.id}/restore`, { fromVersion: 1, version: 1, impact: '' }],
    ] as const
    for (const [method, path, body] of missing) assert.equal((await s(method, path, body)).status, 404, `${method} ${path}`)

    // References to another tenant's resources are refused as well.
    const own = (await s('POST', '/admin/apis', manual('/open/sales/orders'))).json
    assert.equal((await s('POST', '/admin/keys', { name: 'x', apiIds: [api.id] })).status, 400)
    assert.equal((await s('PATCH', `/admin/projects/${(await s('POST', '/admin/projects', { name: 'Contacts' })).json.id}/apis`,
      { operation: 'add', apiIds: [api.id] })).status, 404)
    assert.equal((await s('PATCH', `/admin/projects/${project.id}/apis`, { operation: 'add', apiIds: [own.id] })).status, 404)
    assert.equal((await s('POST', '/admin/apis', { ...manual('/open/sales/p'), projectIds: [project.id] })).status, 404)
    assert.equal((await s('POST', '/admin/apis', { ...manual('/open/sales/r'), mode: 'REALTIME', datasourceId: source.id, sql: 'SELECT 1' })).status, 404)
    assert.equal((await s('POST', '/admin/apis/test', { api: { mode: 'REALTIME', datasourceId: source.id, sql: 'SELECT 1' } })).status, 404)
    assert.equal((await s('POST', '/admin/apis', { ...manual('/open/sales/x'), mode: 'XINGCHEN', auth: 'EXTERNAL',
      authConnectionId: connection.id, xingchenConnectionId: connection.id })).status, 404)
    // Names are per tenant.
    assert.equal((await s('POST', '/admin/datasources', datasource)).status, 201)
    assert.equal((await s('POST', '/admin/connections', { name: 'platform', kind: 'XINGCHEN', config: { baseUrl: 'https://agent.example.invalid/v1' } })).status, 201)
    // The Studio entry is one for the platform.
    assert.equal((await s('POST', '/admin/connections', { name: 'Studio', kind: 'DATASKILL', config: {} })).status, 400)

    // The database refuses what a forgotten check would let through.
    assert.throws(() => f.db.prepare('INSERT INTO api_key_access (key_id, api_id) VALUES (?, ?)').run(key.id, own.id), /cross-tenant/)
    assert.throws(() => f.db.prepare('UPDATE api SET tenant_id = ? WHERE id = ?').run(DEFAULT_TENANT, own.id), /cross-tenant/)

    // The platform administrator can enter any tenant.
    assert.deepEqual((await admin('GET', '/admin/apis', undefined, 'sales')).json.map((item: { id: number }) => item.id), [own.id])
    // Operation records name only the acting tenant's resources.
    const salesRecords = (await s('GET', '/admin/audit')).json.items
    assert.ok(salesRecords.length && salesRecords.every((item: { username: string }) => item.username === 'bob'))
    const foreign = [`接口 #${api.id}`, `数据源 #${source.id}`, `连接 #${connection.id}`, `项目 #${project.id}`, `调用密钥 #${key.id}`, `授权规则集 #${ruleSet.id}`]
    const named = salesRecords.filter((item: { target: string | null }) => foreign.some(prefix => item.target?.startsWith(prefix)))
    assert.ok(named.length >= foreign.length)
    assert.ok(named.every((item: { target: string }) => !item.target.includes('「')), 'another tenant\'s names never appear')
    assert.ok((await admin('GET', '/admin/audit')).json.items.every((item: { tenantId: number | null }) => item.tenantId === DEFAULT_TENANT))
    assert.equal((await s('GET', '/admin/audit?all=true')).status, 403)
    assert.ok((await admin('GET', '/admin/audit?all=true')).json.items.some((item: { tenantId: number | null }) => item.tenantId === null))
  } finally { await f.close() }
})

test('open paths are unique across tenants and a tenant\'s paths carry its code', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    const s = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    assert.equal((await s('POST', '/admin/apis', manual('/open/orders'))).status, 400)
    assert.equal((await s('POST', '/admin/apis', manual('/open/sales'))).status, 400)
    const orders = (await s('POST', '/admin/apis', manual('/open/sales/orders'))).json
    assert.equal((await s('POST', `/admin/apis/${orders.id}/rows`, { id: 'sales-row' })).status, 201)
    // The default tenant keeps any path, except under another tenant's code.
    assert.equal((await admin('POST', '/admin/apis', manual('/open/sales/other'))).status, 400)
    assert.equal((await admin('POST', '/admin/apis', manual('/open/orders'))).status, 201)
    // Codes cannot clash with existing paths or system routes.
    assert.equal((await admin('POST', '/admin/tenants', { code: 'orders', name: 'Orders' })).status, 409)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'dataskill', name: 'Studio' })).status, 400)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'Sales2', name: 'Upper' })).status, 400)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'sales', name: 'Again' })).status, 409)
    // Copies keep the prefix.
    assert.equal((await s('POST', `/admin/apis/${orders.id}/copy`)).json.path, '/open/sales/orders_copy')

    // Callers need no tenant header: the path finds the API.
    const call = await f.open('/open/sales/orders')
    assert.equal(call.status, 200)
    assert.deepEqual(call.json.data, [{ id: 'sales-row' }])
    // Each tenant's call log has its own calls; calls that matched nothing go to the platform view only.
    await f.open('/open/nothing-here')
    assert.deepEqual((await s('GET', '/admin/logs')).json.items.map((item: { path: string }) => item.path), ['/open/sales/orders'])
    assert.deepEqual((await admin('GET', '/admin/logs')).json.items.map((item: { path: string }) => item.path), ['/open/nothing-here'])
    assert.equal((await s('GET', '/admin/logs/stats')).json.total, 1)
    const salesLog = (await s('GET', '/admin/logs')).json.items[0].id
    assert.equal((await admin('GET', `/admin/logs/${salesLog}/details`)).status, 404)
    assert.equal((await admin('GET', `/admin/logs/${salesLog}/details`, undefined, 'sales')).status, 200)
  } finally { await f.close() }
})

test('tenant administrators see the accounts they can add and create accounts of their own tenant', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    assert.equal((await admin('POST', '/admin/users', { username: '10001', password: 'synthetic-pass-1' })).status, 201)
    const b = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    // Names only, without those who are members already.
    assert.deepEqual((await b('GET', '/admin/members/candidates')).json, [{ username: '10001' }, { username: 'admin' }])

    const created = await b('POST', '/admin/members', { username: '10002', password: 'synthetic-pass-2', role: 'MEMBER', platformAdmin: true })
    assert.deepEqual([created.status, created.json.username, created.json.role], [201, '10002', 'MEMBER'])
    const member = await f.session('10002', 'synthetic-pass-2')
    const account = (await member('GET', '/auth/session')).json
    assert.equal(account.platformAdmin, false, 'never a platform administrator')
    assert.deepEqual(account.tenants.map((t: { code: string }) => t.code), ['sales'])
    const record = f.audit.list(null, { username: 'bob' }).items.find(item => item.target === '成员 10002')!
    assert.equal(record.action, '新增用户并添加成员')

    // An existing account keeps its password, and a refused request leaves no account behind.
    assert.equal((await b('POST', '/admin/members', { username: '10001', password: 'another-pass-123', role: 'MEMBER' })).status, 409)
    await f.session('10001', 'synthetic-pass-1')
    assert.equal((await b('POST', '/admin/members', { username: '10003', password: 'short', role: 'MEMBER' })).status, 400)
    assert.equal((await b('POST', '/admin/members', { username: '10003', password: 'synthetic-pass-3', role: 'OWNER' })).status, 400)
    assert.deepEqual((await b('GET', '/admin/members/candidates')).json, [{ username: '10001' }, { username: 'admin' }])

    // Neither members nor administrators of another tenant get here.
    for (const tenant of ['sales', undefined]) {
      const denied = tenant ? 403 : 404
      assert.equal((await member('GET', '/admin/members/candidates', undefined, tenant)).status, denied)
      assert.equal((await member('POST', '/admin/members', { username: '10004', password: 'synthetic-pass-4', role: 'ADMIN' }, tenant)).status, denied)
    }
  } finally { await f.close() }
})

test('members work on APIs while administrators manage connections, keys and members; removal applies at once', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    assert.equal((await admin('POST', '/admin/users', { username: 'carol', password: 'carol-password-1' })).status, 201)
    assert.equal((await bob('POST', '/admin/members', { username: 'CAROL', role: 'MEMBER' }, 'sales')).status, 201)
    assert.equal((await bob('POST', '/admin/members', { username: 'nobody', role: 'MEMBER' }, 'sales')).status, 404)
    const carol = await f.session('carol', 'carol-password-1')
    const c = (method: string, path: string, body?: unknown) => carol(method, path, body, 'sales')
    const identity = (await bob('POST', '/admin/connections', { name: 'identity', kind: 'EXTERNAL_AUTH', config: {
      url: 'https://identity.example.invalid/verify', inputHeader: 'Authorization', bindings: [] } }, 'sales')).json

    assert.equal((await c('GET', '/admin/apis')).status, 200)
    // Members pick a data source by name; where it points and as whom stays with the administrators.
    const hr = (await bob('POST', '/admin/datasources', { ...datasource, name: 'HR' }, 'sales')).json
    assert.deepEqual(Object.keys((await c('GET', '/admin/datasources')).json[0]).sort(), ['createdAt', 'enabled', 'id', 'name', 'updatedAt', 'version'])
    assert.equal((await bob('GET', '/admin/datasources', undefined, 'sales')).json[0].host, hr.host)
    assert.equal((await c('GET', '/admin/connections')).status, 200)
    for (const [method, path, body] of [
      ['GET', '/admin/keys'], ['POST', '/admin/keys', { name: 'x', apiIds: [] }], ['GET', '/admin/members'], ['GET', '/admin/audit'],
      ['POST', '/admin/datasources', datasource], ['GET', `/admin/connections/${identity.id}`],
      ['POST', '/admin/connections', { name: 'x', kind: 'XINGCHEN', config: { baseUrl: 'https://agent.example.invalid/v1' } }],
      ['PUT', '/admin/directory', {}], ['POST', '/admin/directory/sync'],
      // Testing inline identity settings would send requests to any address.
      ['POST', '/admin/external-auth/test', { externalAuth: { url: 'https://elsewhere.example.invalid' } }],
      ['GET', '/admin/users'], ['GET', '/admin/tenants'], ['GET', '/admin/exports'],
    ] as const) assert.equal((await c(method, path, body)).status, 403, `${method} ${path}`)
    // APIs only reference connections; inline identity settings are refused for everyone.
    const inline = { ...manual('/open/sales/inline'), auth: 'EXTERNAL', externalAuth: { url: 'https://elsewhere.example.invalid' } }
    assert.equal((await c('POST', '/admin/apis', inline)).status, 400)
    // Members choose connections but never see their settings, which hold verifier secrets.
    const guarded = (await bob('POST', '/admin/apis', { ...manual('/open/sales/guarded'), auth: 'EXTERNAL', authConnectionId: identity.id,
      accessPolicy: { enabled: false } }, 'sales')).json
    assert.equal(guarded.externalAuth.url, 'https://identity.example.invalid/verify')
    assert.equal((await c('GET', `/admin/apis/${guarded.id}`)).json.externalAuth, null)
    assert.equal((await c('POST', `/admin/apis/${guarded.id}/copy`)).json.externalAuth, null)
    const api = await c('POST', '/admin/apis', manual('/open/sales/by-carol'))
    assert.equal(api.status, 201)
    assert.equal((await c('POST', `/admin/apis/${api.json.id}/rows`, { id: 'r' })).status, 201)
    assert.deepEqual((await carol('GET', '/auth/session')).json.tenants.map((t: { code: string; role: string }) => [t.code, t.role]), [['sales', 'MEMBER']])

    // A tenant keeps an administrator; a removed member loses access with the next request.
    assert.equal((await bob('PUT', '/admin/members/bob', { role: 'MEMBER' }, 'sales')).status, 409)
    assert.equal((await bob('DELETE', '/admin/members/bob', undefined, 'sales')).status, 409)
    assert.equal((await bob('PUT', '/admin/members/carol', { role: 'ADMIN' }, 'sales')).status, 200)
    assert.equal((await c('GET', '/admin/keys')).status, 200)
    assert.equal((await bob('DELETE', '/admin/members/carol', undefined, 'sales')).status, 204)
    assert.equal((await c('GET', '/admin/apis')).status, 404)

    // Platform administration is granted and withdrawn by platform administrators, never by oneself.
    assert.equal((await admin('PUT', '/admin/users/admin/platform-admin', { platformAdmin: false })).status, 400)
    assert.equal((await admin('PUT', '/admin/users/carol/platform-admin', { platformAdmin: true })).status, 200)
    assert.equal((await c('GET', '/admin/apis')).status, 200)
    assert.equal((await carol('GET', '/admin/tenants')).status, 200)
  } finally { await f.close() }
})

test('a disabled tenant is read-only and unreachable; deleting it removes its data and nothing else', async () => {
  const f = fixture()
  try {
    const { admin, bob, sales } = await twoTenants(f)
    const s = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    const api = (await s('POST', '/admin/apis', { ...manual('/open/sales/orders'), auth: 'API_KEY' })).json
    for (let index = 0; index < 5; index++) assert.equal((await s('POST', `/admin/apis/${api.id}/rows`, { id: `row-${index}` })).status, 201)
    const key = (await s('POST', '/admin/keys', { name: 'x', apiIds: [api.id] })).json
    assert.equal((await s('POST', '/admin/datasources', datasource)).status, 201)
    assert.equal((await s('POST', '/admin/projects', { name: 'p' })).status, 201)
    assert.equal((await s('POST', '/admin/access-rule-sets', { name: 'r', allow: [{ staffNos: ['0001'] }] })).status, 201)
    const kept = (await admin('POST', '/admin/apis', manual('/open/kept'))).json
    assert.equal((await admin('POST', `/admin/apis/${kept.id}/rows`, { id: 'default-row' })).status, 201)
    assert.equal((await f.open('/open/sales/orders', { 'X-API-Key': key.key })).status, 200)
    assert.equal((await f.open('/open/kept', { 'X-API-Key': key.key })).status, 200)

    assert.equal((await admin('DELETE', `/admin/tenants/${sales}`)).status, 409, 'only a disabled tenant can be deleted')
    assert.equal((await admin('POST', `/admin/tenants/${DEFAULT_TENANT}/disable`)).status, 400)
    assert.equal((await admin('POST', `/admin/tenants/${sales}/disable`)).status, 200)
    assert.equal((await f.open('/open/sales/orders', { 'X-API-Key': key.key })).status, 404)
    assert.equal((await s('GET', '/admin/apis')).status, 200)
    assert.equal((await s('POST', '/admin/projects', { name: 'q' })).status, 403)
    assert.equal((await admin('POST', `/admin/tenants/${sales}/enable`)).status, 200)
    assert.equal((await f.open('/open/sales/orders', { 'X-API-Key': key.key })).status, 200)

    assert.equal((await admin('POST', `/admin/tenants/${sales}/disable`)).status, 200)
    await f.apis.deleteTenant(sales)
    assert.equal((await s('GET', '/admin/apis')).status, 404)
    assert.deepEqual((await admin('GET', '/admin/tenants')).json.map((t: { code: string }) => t.code), ['default'])
    for (const table of ['api', 'api_key', 'datasource', 'project', 'access_rule_set', 'access_rule_set_version', 'connection']) {
      assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = ?`).get(sales)!.n, 0, table)
    }
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM api_row WHERE api_id = ?').get(api.id)!.n, 0)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM tenant_member').get()!.n, 1)
    assert.deepEqual(f.auth.listUsers().map(user => user.username), ['admin', 'bob'], 'accounts outlive their tenants')
    assert.deepEqual((await f.open('/open/kept')).json.data, [{ id: 'default-row' }])
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), [])
    // The code is free again.
    assert.equal((await admin('POST', '/admin/tenants', { code: 'sales', name: '销售' })).status, 201)
  } finally { await f.close() }
})

test('a tenant\'s own query limit leaves the other slots to other tenants', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const f = fixture()
  try {
    const { admin, bob, sales } = await twoTenants(f)
    const tenant = (await admin('GET', '/admin/tenants')).json.find((t: { id: number }) => t.id === sales)
    assert.equal((await admin('PUT', `/admin/tenants/${sales}`, { name: tenant.name, maxConcurrentQueries: 1, version: tenant.version })).status, 200)
    const url = new URL(PG_URL!)
    const pg = { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
    const slow = (path: string, sourceId: number) => ({ ...manual(path), mode: 'REALTIME', datasourceId: sourceId, sql: 'SELECT pg_sleep(0.3)::text AS slept', params: [] })
    const salesSource = (await bob('POST', '/admin/datasources', pg, 'sales')).json
    const defaultSource = (await admin('POST', '/admin/datasources', pg)).json
    assert.equal((await bob('POST', '/admin/apis', slow('/open/sales/slow', salesSource.id), 'sales')).status, 201)
    assert.equal((await admin('POST', '/admin/apis', slow('/open/slow', defaultSource.id))).status, 201)
    const statuses = await Promise.all([f.open('/open/sales/slow'), f.open('/open/sales/slow'), f.open('/open/slow')])
    assert.deepEqual(statuses.map(response => response.status).sort(), [200, 200, 503])
    assert.equal(statuses[2].status, 200, 'the default tenant has no limit of its own')
  } finally { await f.close() }
})

test('platform administrators share identity services and Xingchen platforms; other tenants use them without seeing or changing them', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    const s = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    const verifier = { url: 'https://uap.example.invalid/verify', method: 'GET', inputHeader: 'Authorization', inputPrefix: 'Bearer ',
      tokenLocation: 'header', tokenName: 'Authorization', tokenPrefix: 'Bearer ', successPath: 'active', successValue: true,
      headers: { 'X-Service-Key': 'synthetic-signing-key' }, bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] }
    const uap = (await admin('POST', '/admin/connections', { name: 'UAP', kind: 'EXTERNAL_AUTH', config: verifier, shared: true })).json
    const star = (await admin('POST', '/admin/connections', { name: '星辰', kind: 'XINGCHEN', config: { baseUrl: 'https://agent.example.invalid/v1' }, shared: true })).json
    const own = (await admin('POST', '/admin/connections', { name: 'private', kind: 'EXTERNAL_AUTH', config: verifier })).json
    assert.equal(uap.shared, true)
    assert.equal((await admin('POST', '/admin/connections', { name: 'Studio', kind: 'DATASKILL', config: {}, shared: true })).status, 400)

    // Other tenants list what is shared, without settings, and cannot open, change, delete or extend it.
    const listed = (await s('GET', '/admin/connections')).json
    assert.deepEqual(listed.map((c: { name: string; owned: boolean; shared: boolean }) => [c.name, c.owned, c.shared]), [['UAP', false, true], ['星辰', false, true]])
    assert.ok(!JSON.stringify(listed).includes('uap.example') && !JSON.stringify(listed).includes('synthetic-signing-key') && !JSON.stringify(listed).includes('agent.example'))
    assert.equal((await s('GET', `/admin/connections/${uap.id}`)).status, 404)
    assert.equal((await s('PUT', `/admin/connections/${uap.id}`, { ...uap, config: { ...verifier, url: 'https://evil.example.invalid' } })).status, 404)
    assert.equal((await s('DELETE', `/admin/connections/${uap.id}`)).status, 404)
    assert.equal((await s('POST', `/admin/connections`, { name: 'mine', kind: 'EXTERNAL_AUTH', config: verifier, shared: true })).status, 403)
    assert.equal((await s('POST', '/admin/apis', { ...manual('/open/sales/private'), auth: 'EXTERNAL', authConnectionId: own.id, accessPolicy: { enabled: false } })).status, 404)

    // They can use it in their APIs and test it; the API shows no connection settings to them.
    const keys = sm2.generateKeyPairHex()
    const forward = { ...manual('/open/sales/ask'), mode: 'XINGCHEN', method: 'POST', auth: 'EXTERNAL', authConnectionId: uap.id, xingchenConnectionId: star.id,
      params: [{ name: 'q', type: 'string', required: true }], accessPolicy: { enabled: false },
      xingchen: { appId: 'app', apiKey: 'synthetic-app-key', publicKey: keys.publicKey, staffCodeBinding: '_auth_staff',
        inputMappings: [{ parameter: 'q', variable: 'q' }], queryParam: 'q', conversationParam: '', responseMode: 'blocking' } }
    const api = await s('POST', '/admin/apis', forward)
    assert.equal(api.status, 201, JSON.stringify(api.json))
    assert.equal(api.json.externalAuth, null)
    assert.equal(api.json.xingchen.baseUrl, '')
    assert.equal(api.json.xingchen.apiKey, 'synthetic-app-key', 'the tenant\'s own application settings stay visible')
    assert.equal((await admin('GET', `/admin/apis/${api.json.id}`, undefined, 'sales')).json.externalAuth.url, verifier.url)
    assert.equal((await s('POST', '/admin/external-auth/test', { connectionId: uap.id })).status, 400, 'reaches the verifier step; no credential given')
    // Usage by other tenants is a count for the owner, never their API names.
    const owned = (await admin('GET', '/admin/connections')).json.find((c: { id: number }) => c.id === uap.id)
    assert.deepEqual([owned.usedBy, owned.usedByOtherTenants], [[], 1])

    // Sharing stays while used elsewhere: no withdrawing, deleting, or deleting the owning tenant.
    assert.equal((await admin('PUT', `/admin/connections/${star.id}`, { ...star, shared: false })).status, 409)
    assert.equal((await admin('DELETE', `/admin/connections/${uap.id}`)).status, 409)
    assert.throws(() => f.db.prepare('UPDATE connection SET shared = 0 WHERE id = ?').run(uap.id), /cross-tenant/)
    // Only platform administrators change a shared connection, even in its own tenant.
    assert.equal((await admin('POST', '/admin/users', { username: 'dora', password: 'dora-password-12' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'dora', role: 'ADMIN' })).status, 201)
    const dora = await f.session('dora', 'dora-password-12')
    assert.equal((await dora('PUT', `/admin/connections/${uap.id}`, { ...uap, config: verifier, version: uap.version })).status, 403)
    assert.equal((await dora('PUT', `/admin/connections/${own.id}`, { ...own, config: verifier, shared: true })).status, 403)
    assert.equal((await admin('PUT', `/admin/connections/${uap.id}`, { ...uap, config: verifier, version: uap.version })).status, 200)

    // Once the other tenant lets go, sharing can be withdrawn and it disappears from that tenant.
    assert.equal((await s('DELETE', `/admin/apis/${api.json.id}`)).status, 204)
    assert.equal((await admin('PUT', `/admin/connections/${star.id}`, { ...star, shared: false })).status, 200)
    assert.deepEqual((await s('GET', '/admin/connections')).json.map((c: { name: string }) => c.name), ['UAP'])
    assert.equal((await s('POST', '/admin/apis', forward)).status, 404)
  } finally { await f.close() }
})

test('a platform administrator shares one staff directory; each tenant decides access by it or by its own', async () => {
  const f = fixture()
  try {
    const { admin, bob, sales } = await twoTenants(f)
    const s = (method: string, path: string, body?: unknown) => bob(method, path, body, 'sales')
    // A synced directory in each tenant, with different people.
    const directory = (tenantId: number, staffNo: string, department: string, sql: string) => {
      f.db.prepare('INSERT INTO staff_directory (tenant_id, config, snapshot_version, synced_at) VALUES (?, ?, 1, ?)')
        .run(tenantId, encrypt(f.config.secretKey, JSON.stringify({ datasourceId: 0, sql })), new Date().toISOString())
      f.db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (?, ?, ?)').run(tenantId, staffNo, JSON.stringify({ staffNo,
        name: staffNo, department: [department], employmentUnified: null, employmentLocal: null, posts: [] }))
    }
    directory(DEFAULT_TENANT, '0001', '总部', 'SELECT * FROM hq_staff')
    directory(sales, '9001', '销售部', 'SELECT * FROM sales_staff')
    const allow0001 = { policy: { enabled: true, staffBinding: '_auth_staff', deny: [],
      allow: [{ staffNos: ['0001'], departments: [], posts: [], employmentUnified: [], employmentLocal: [] }] }, staffNo: '0001' }

    // Only platform administrators share, one directory at a time.
    assert.equal((await s('PUT', '/admin/directory/sharing', { shared: true })).status, 403)
    assert.equal((await s('PUT', '/admin/directory/source', { useShared: true })).status, 400, 'nothing is shared yet')
    assert.equal((await admin('PUT', '/admin/directory/sharing', { shared: true })).json.shared, true)
    assert.equal((await admin('PUT', '/admin/directory/sharing', { shared: true }, 'sales')).status, 409)

    // The tenant sees what is shared but keeps its own directory until it switches.
    const before = (await s('GET', '/admin/directory')).json
    assert.deepEqual([before.usingShared, before.sharedDirectory.name, before.sharedDirectory.count], [false, '默认空间', 1])
    assert.equal((await s('POST', '/admin/access/preview', allow0001)).json.reason, '工号不在当前有效人员目录')
    const lookup = async () => (await s('POST', '/admin/directory/members/lookup', { staffNos: ['0001', '9001'] })).json.map((m: { staffNo: string }) => m.staffNo)
    assert.deepEqual(await lookup(), ['9001'])
    const after = (await s('PUT', '/admin/directory/source', { useShared: true })).json
    assert.equal(after.usingShared, true)
    assert.equal(after.config.sql, 'SELECT * FROM sales_staff', 'its own settings are kept for switching back')
    assert.ok(!JSON.stringify(after).includes('hq_staff'), 'the shared directory\'s settings are not shown')
    assert.equal((await s('POST', '/admin/access/preview', allow0001)).json.allowed, true)
    assert.deepEqual((await s('GET', '/admin/directory/members')).json.items.map((m: { staffNo: string }) => m.staffNo), ['0001'])
    assert.deepEqual(await lookup(), ['0001'])
    assert.deepEqual((await s('GET', '/admin/directory/options')).json.departments, [['总部']])
    assert.equal((await admin('GET', '/admin/directory')).json.usedByOtherTenants, 1)

    // A directory in use stays shared, and its tenant stays.
    assert.equal((await admin('PUT', '/admin/directory/sharing', { shared: false })).status, 409)
    assert.throws(() => f.db.prepare('UPDATE staff_directory SET shared = 0 WHERE tenant_id = ?').run(DEFAULT_TENANT), /cross-tenant/)
    assert.equal((await s('PUT', '/admin/directory/source', { useShared: false })).json.usingShared, false)
    assert.equal((await s('POST', '/admin/access/preview', allow0001)).json.allowed, false)
    assert.equal((await admin('PUT', '/admin/directory/sharing', { shared: false })).json.shared, false)

    // The other way round: the default tenant uses the sales directory, so sales cannot be deleted.
    assert.equal((await admin('PUT', '/admin/directory/sharing', { shared: true }, 'sales')).status, 200)
    // While shared, it decides access in other tenants: its own tenant's administrators can no longer change what it
    // holds, through its settings, a forced overwrite or the data source it reads. Platform administrators can.
    const hr = (await s('POST', '/admin/datasources', { name: 'HR', host: 'hr.example.invalid', database: 'hr', username: 'reader', password: 'synthetic-password' })).json
    f.db.prepare('UPDATE staff_directory SET config = ? WHERE tenant_id = ?')
      .run(encrypt(f.config.secretKey, JSON.stringify({ datasourceId: hr.id, sql: 'SELECT * FROM sales_staff' })), sales)
    const shared = (await s('GET', '/admin/directory')).json
    assert.equal((await s('PUT', '/admin/directory', { ...shared.config, version: shared.version })).status, 403)
    assert.equal((await s('POST', '/admin/directory/history/1/force')).status, 403)
    assert.equal((await s('PUT', `/admin/datasources/${hr.id}`, { ...hr, host: 'elsewhere.example.invalid' })).status, 403)
    assert.equal((await admin('POST', '/admin/directory/history/1/force', undefined, 'sales')).status, 409, 'past the guard: no such batch')
    assert.equal((await admin('PUT', `/admin/datasources/${hr.id}`, { ...hr, name: 'HR 主库' }, 'sales')).status, 200)
    const other = (await s('POST', '/admin/datasources', { name: 'CRM', host: 'crm.example.invalid', database: 'crm', username: 'reader', password: 'synthetic-password' })).json
    assert.equal((await s('PUT', `/admin/datasources/${other.id}`, { ...other, name: 'CRM 主库' })).status, 200, 'other data sources stay the tenant\'s')
    assert.equal((await admin('PUT', '/admin/directory/source', { useShared: true })).json.sharedDirectory.name, '销售')
    // Disabled, its directory would not be synced any more: refused while another tenant uses it.
    const disabled = await admin('POST', `/admin/tenants/${sales}/disable`)
    assert.equal(disabled.status, 409)
    assert.match(disabled.json.message, /其他租户正在使用/)
    assert.equal((await admin('PUT', '/admin/directory/source', { useShared: false })).status, 200)
    assert.equal((await admin('POST', `/admin/tenants/${sales}/disable`)).status, 200)
    assert.equal((await admin('PUT', '/admin/directory/source', { useShared: true })).status, 200, 'chosen afterwards, it still blocks the deletion')
    assert.equal((await admin('DELETE', `/admin/tenants/${sales}`)).status, 409)
    assert.equal((await admin('PUT', '/admin/directory/source', { useShared: false })).status, 200)
    assert.equal((await admin('DELETE', `/admin/tenants/${sales}`)).status, 202)
  } finally { await f.close() }
})

test('members do not learn from a failed sync where a data source points; administrators do', async () => {
  const f = fixture()
  try {
    const { admin, bob } = await twoTenants(f)
    assert.equal((await admin('POST', '/admin/users', { username: 'carol', password: 'carol-password-1' })).status, 201)
    assert.equal((await bob('POST', '/admin/members', { username: 'carol', role: 'MEMBER' }, 'sales')).status, 201)
    const carol = await f.session('carol', 'carol-password-1')
    // Nothing listens on port 1.
    const source = (await bob('POST', '/admin/datasources', { ...datasource, port: 1 }, 'sales')).json
    const draft = { name: 'snap', code: 'sales_snap', path: '/open/sales/snap', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
      sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', fields: [{ name: 'id', type: 'integer' }], filters: [] }
    const api = (await carol('POST', '/admin/apis', draft, 'sales')).json
    const seen = async (session: typeof carol) => {
      const call = async (method: string, path: string, body?: unknown) => (await session(method, path, body, 'sales')).json
      return [(await call('POST', `/admin/apis/${api.id}/sync`)).message, (await call('GET', `/admin/apis/${api.id}`)).syncError,
        (await call('GET', '/admin/apis'))[0].syncError, (await call('GET', `/admin/apis/${api.id}/sync-history`)).items[0].error,
        (await call('POST', '/admin/apis/test', { api: { ...draft, mode: 'REALTIME' }, params: {} })).message]
    }
    for (const message of await seen(carol)) assert.equal(message, '数据源连接失败，请联系租户管理员检查数据源')
    for (const message of await seen(bob)) assert.match(message, /^数据源连接失败：.*127\.0\.0\.1:1/)
  } finally { await f.close() }
})

test('the API document gives the address callers use, also behind an HTTPS proxy', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    const cookie = `databridge_session=${await f.auth.login('admin', 'synthetic-admin-password', 'test')}`
    const server = async (proto?: string) => (await (await f.app.request('http://bridge.example.invalid/admin/api-docs',
      { headers: { cookie, ...(proto ? { 'X-Forwarded-Proto': proto } : {}) } })).json()).servers[0].url
    assert.equal(await server('https'), 'http://bridge.example.invalid', 'the header counts only from a trusted proxy')
    f.config.trustProxy = 1
    assert.equal(await server('https'), 'https://bridge.example.invalid')
    assert.equal(await server(), 'http://bridge.example.invalid')
  } finally { await f.close() }
})

test('the choices for access rules follow each version of the staff directory', async () => {
  const f = fixture()
  try {
    f.db.prepare('INSERT INTO staff_directory (tenant_id, config, snapshot_version, synced_at) VALUES (?, ?, 1, ?)')
      .run(DEFAULT_TENANT, encrypt(f.config.secretKey, '{}'), new Date().toISOString())
    const person = (staffNo: string, post: string) => f.db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (?, ?, ?)').run(DEFAULT_TENANT, staffNo,
      JSON.stringify({ staffNo, name: staffNo, department: ['总部'], employmentUnified: null, employmentLocal: null, posts: [post] }))
    const posts = () => f.apis.directory.options(DEFAULT_TENANT).posts
    person('0001', '会计')
    assert.deepEqual(posts(), ['会计'])
    person('0002', '出纳')
    f.db.exec('UPDATE staff_directory SET snapshot_version = 2')
    assert.deepEqual([...posts()].sort(), ['会计', '出纳'].sort())
  } finally { await f.close() }
})
