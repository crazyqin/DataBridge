import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { undoV24 } from './legacy.ts'
import { DatabaseSync } from 'node:sqlite'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import type { ExternalAuthTrace } from '../server/auth-diagnostics.ts'

const PG_URL = process.env.TEST_PG_URL
const manual = (path: string) => ({ name: path, code: path.replace(/\W/g, '_').replace(/^_+/, ''), path, mode: 'MANUAL', auth: 'API_KEY',
  fields: [{ name: 'id', type: 'string', required: true }] })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-integrity-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  let db = openDb(config.dbFile)
  let sources = new Sources(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const auth = new Auth(db, config)
  const app = createApp({ config, db, auth, sources, apis, logs })
  async function session(username: string, password: string) {
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return async (method: string, path: string, body?: unknown, tenant?: string, headers: Record<string, string> = {}) => {
      const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
        'X-Requested-With': 'DataBridge', cookie, 'Content-Type': 'application/json', ...(tenant ? { 'X-DataBridge-Tenant': tenant } : {}), ...headers } })
      const text = await response.text()
      return { status: response.status, json: text ? JSON.parse(text) : undefined }
    }
  }
  return {
    config, get db() { return db }, get apis() { return apis }, get sources() { return sources }, get logs() { return logs }, auth, app, session,
    /** Closes and opens the database again, as a restart (or an upgrade) does. */
    async reopen() {
      apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
      db = openDb(config.dbFile); sources = new Sources(db, config); apis = new Apis(db, sources, config); logs = new Logs(db)
    },
    async close() { apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('the ID of a deleted API is never given to a new one, also for IDs only the call log still knows', async () => {
  const f = fixture()
  try {
    const first = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/first'))
    const second = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/second'))
    f.logs.write({ tenantId: DEFAULT_TENANT, requestId: 'old', at: new Date(Date.now() - 60_000).toISOString(), apiId: second.id, mode: 'MANUAL',
      elapsedMs: 1, rowCount: 0, ok: true, error: null, requestTrace: { method: 'GET', path: '/open/second', api: { name: '第二个接口' } } as never })
    await f.apis.remove(DEFAULT_TENANT, second.id)
    const third = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/third'))
    assert.ok(third.id > second.id, `${third.id} > ${second.id}`)
    assert.equal(f.apis.copy(DEFAULT_TENANT, first.id).id, third.id + 1)
    // The list keeps the name an API had when it was called.
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: false }, {}).items[0].apiName, '第二个接口')

    // Upgrading: the counter starts above the IDs of existing APIs and of deleted APIs still in the log; existing
    // snapshots keep their key fields, so remarks carry over as before.
    const snapshot = f.apis.save(DEFAULT_TENANT, undefined, { ...manual('/open/snapshot'), mode: 'SNAPSHOT', fields: [], keyFields: ['code', 'region'],
      datasourceId: f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: 'localhost', database: 'x', username: 'x', password: 'x' }).id,
      sql: 'SELECT 1 AS code, 2 AS region', cron: '0 0 1 * * *' })
    undoV24(f.db)
    f.db.exec(`DROP TABLE user_tour; ALTER TABLE api DROP COLUMN row_key_fields; DROP TABLE api_sequence; PRAGMA user_version = 19;
      INSERT INTO request_log (tenant_id, request_id, at, api_id, mode, elapsed_ms, row_count, ok) VALUES (1, 'deleted', '2026-01-01T00:00:00Z', 500, 'MANUAL', 1, 0, 1)`)
    await f.reopen()
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, snapshot.id).rowKeyFields, ['code', 'region'])
    assert.equal(f.apis.save(DEFAULT_TENANT, undefined, manual('/open/after-upgrade')).id, 501)
    const check = new DatabaseSync(f.config.dbFile, { readOnly: true })
    assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal((check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok')
    check.close()
  } finally {
    await f.close()
  }
})

test('calls of an earlier API that had the same ID are not listed as the current API\'s', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, manual('/open/reused'))
    const write = (requestId: string, at: string, name: string) => f.logs.write({ tenantId: DEFAULT_TENANT, requestId, at, apiId: api.id, mode: 'MANUAL',
      elapsedMs: 1, rowCount: 0, ok: true, error: null, requestTrace: { method: 'GET', path: '/open/x', api: { name } } as never })
    write('before', '2020-01-01T00:00:00.000Z', '已删除的旧接口')
    write('after', new Date().toISOString(), api.name)
    const listed = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: false }, { apiId: String(api.id) }).items
    assert.deepEqual(listed.map(item => [item.requestId, item.apiName]), [['after', api.name]])
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: false }, {}).items.length, 2)
  } finally {
    await f.close()
  }
})

test('deleting an account may not leave a tenant with members but no administrator', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    const admin = await f.session('admin', 'synthetic-admin-password')
    for (const username of ['bob', 'carol', 'dave']) assert.equal((await admin('POST', '/admin/users', { username, password: `${username}-password-12` })).status, 201)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'sales', name: '销售部', adminUsername: 'bob' })).status, 201)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'ops', name: '运维部', adminUsername: 'bob' })).status, 201)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'solo', name: '独立组', adminUsername: 'bob' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'carol', role: 'MEMBER' }, 'sales')).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'dave', role: 'MEMBER' }, 'ops')).status, 201)

    const refused = await admin('DELETE', '/admin/users/bob')
    assert.equal(refused.status, 409)
    assert.match(refused.json.message, /「销售部」、「运维部」唯一的管理员/)
    assert.doesNotMatch(refused.json.message, /独立组/) // no other members there
    assert.equal((await admin('GET', '/admin/members', undefined, 'sales')).json.length, 2) // nothing was removed
    assert.ok(await f.session('bob', 'bob-password-12'))

    assert.equal((await admin('PUT', '/admin/members/carol', { role: 'ADMIN' }, 'sales')).status, 200)
    assert.match((await admin('DELETE', '/admin/users/bob')).json.message, /「运维部」唯一的管理员/)
    assert.equal((await admin('PUT', '/admin/members/dave', { role: 'ADMIN' }, 'ops')).status, 200)
    assert.equal((await admin('DELETE', '/admin/users/bob')).status, 204)
    assert.deepEqual((await admin('GET', '/admin/members', undefined, 'sales')).json.map((m: { username: string }) => m.username), ['carol'])
  } finally {
    await f.close()
  }
})

test('tenant members see the outcome of identity verification, administrators the requests and responses', async t => {
  const f = fixture()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff: '0001', phone: '13800138000' }))
  try {
    await f.auth.bootstrap()
    const admin = await f.session('admin', 'synthetic-admin-password')
    assert.equal((await admin('POST', '/admin/users', { username: 'member', password: 'member-password-1' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'member', role: 'MEMBER' })).status, 201)
    const member = await f.session('member', 'member-password-1')
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'UAP', kind: 'EXTERNAL_AUTH', config: {
      url: 'https://uap.internal.example/verify', inputHeader: 'Authorization', successPath: 'active', successValue: true,
      headers: { 'X-Client': 'databridge' }, bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] } })

    // A call logged before this release, with the full diagnostics.
    const full: ExternalAuthTrace = { at: new Date().toISOString(), elapsedMs: 12, ok: true, error: null, detail: null,
      request: { method: 'POST', url: 'https://uap.internal.example/verify', headers: { 'x-client': 'databridge' }, body: '{"token":"[REDACTED]"}', truncated: false },
      response: { status: 200, statusText: 'OK', headers: {}, body: '{"active":true,"phone":"13800138000"}', truncated: false },
      checks: [{ path: 'active', expected: true, actual: true, exists: true, matched: true }] }
    f.logs.write({ tenantId: DEFAULT_TENANT, requestId: 'r', at: full.at, apiId: null, mode: 'MANUAL', elapsedMs: 20, rowCount: 0, ok: true, error: null,
      externalAuthTrace: full, requestTrace: { method: 'GET', path: '/open/x' } as never })
    const logId = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id
    for (const path of [`/admin/logs/${logId}/external-auth`, `/admin/logs/${logId}/details`]) {
      const seen = (await member('GET', path)).json
      const trace = path.endsWith('details') ? seen.externalAuth : seen
      assert.deepEqual([trace.ok, trace.elapsedMs, trace.request, trace.response, trace.checks, trace.redacted], [true, 12, null, null, [], true], path)
      assert.match(trace.detail, /只有租户管理员可以查看/)
      assert.doesNotMatch(JSON.stringify(seen), /uap\.internal|13800138000|x-client/)
      const adminSeen = (await admin('GET', path)).json
      assert.match(JSON.stringify(adminSeen), /uap\.internal\.example/)
    }

    // Tests run by a member show the outcome only, too.
    const api = { ...manual('/open/controlled'), auth: 'EXTERNAL', authConnectionId: connection.id, accessPolicy: { enabled: false } }
    const headers = { 'X-DataBridge-Test-Credential': 'token' }
    const byMember = await member('POST', '/admin/apis/test', { api, params: {} }, undefined, headers)
    assert.equal(byMember.status, 200)
    assert.deepEqual([byMember.json.externalAuthTrace.ok, byMember.json.externalAuthTrace.request], [true, null])
    assert.doesNotMatch(JSON.stringify(byMember.json), /uap\.internal|13800138000/)
    const viaConnection = await member('POST', '/admin/external-auth/test', { connectionId: connection.id }, undefined, headers)
    assert.deepEqual([viaConnection.json.externalAuthTrace.ok, viaConnection.json.externalAuthTrace.response], [true, null])
    const byAdmin = await admin('POST', '/admin/apis/test', { api, params: {} }, undefined, headers)
    assert.match(JSON.stringify(byAdmin.json.externalAuthTrace), /uap\.internal\.example/)
  } finally {
    await f.close()
  }
})

test('after the key fields change, the next successful sync carries no remarks or manual order over', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const f = fixture()
  try {
    const url = new URL(PG_URL!)
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
    const base = { name: 'orders', code: 'orders', path: '/open/orders', mode: 'SNAPSHOT', auth: 'API_KEY', datasourceId: source.id, cron: '0 0 1 * * *' }
    const values = (rows: string) => `SELECT * FROM (VALUES ${rows}) AS t(cust_id, order_id, label)`
    let api = f.apis.save(DEFAULT_TENANT, undefined, { ...base, keyFields: ['cust_id'], sql: values("(100, 1, 'old customer 100'), (200, 2, 'old customer 200')") })
    await f.apis.sync(DEFAULT_TENANT, api.id)
    const rows = async () => (await f.apis.rows(DEFAULT_TENANT, api.id, 1, 10)).items
    const label = (row: { data: unknown }) => (row.data as { label: string }).label
    const byLabel = async (text: string) => (await rows()).find(row => label(row) === text)!
    const remark = async (which: string, text: string) => {
      const row = await byLabel(which)
      f.apis.updateRemark(DEFAULT_TENANT, api.id, row.key, row.version, text)
    }
    await remark('old customer 100', 'VIP')
    await f.apis.moveRow(DEFAULT_TENANT, api.id, (await byLabel('old customer 200')).key, 1)
    // Unchanged keys: remarks and order carry over as before.
    await f.apis.sync(DEFAULT_TENANT, api.id)
    assert.deepEqual((await rows()).map(row => [label(row), row.remark, row.sorted]), [['old customer 200', '', true], ['old customer 100', 'VIP', true]])

    // order_id = 100 is another record than cust_id = 100. A sync that fails keeps the previous snapshot and its remarks.
    api = f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: api.version, keyFields: ['order_id'], sql: values("(300, 100, 'new order 100'), (400, 100, 'duplicate')") })
    await assert.rejects(f.apis.sync(DEFAULT_TENANT, api.id), /唯一键重复/)
    assert.equal((await byLabel('old customer 100')).remark, 'VIP')
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id).rowKeyFields, ['cust_id'])
    api = f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: api.version, keyFields: ['order_id'], sql: values("(300, 100, 'new order 100'), (400, 2, 'new order 2')") })
    await f.apis.sync(DEFAULT_TENANT, api.id)
    assert.deepEqual((await rows()).map(row => [label(row), row.remark, row.sorted]).sort(), [['new order 100', '', false], ['new order 2', '', false]])
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id).rowKeyFields, ['order_id'])
    await remark('new order 100', 'checked')
    await f.apis.sync(DEFAULT_TENANT, api.id)
    assert.equal((await byLabel('new order 100')).remark, 'checked')

    // The order of a compound key counts: [cust_id, order_id] of one row equals [order_id, cust_id] of another.
    api = f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: f.apis.get(DEFAULT_TENANT, api.id).version, keyFields: ['cust_id', 'order_id'], sql: values("(1, 2, 'x'), (2, 1, 'y')") })
    await f.apis.sync(DEFAULT_TENANT, api.id)
    await remark('x', 'only x')
    api = f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: api.version, keyFields: ['order_id', 'cust_id'], sql: values("(1, 2, 'x'), (2, 1, 'y')") })
    await f.apis.sync(DEFAULT_TENANT, api.id)
    assert.deepEqual((await rows()).map(row => row.remark), ['', ''])
  } finally {
    await f.close()
  }
})
