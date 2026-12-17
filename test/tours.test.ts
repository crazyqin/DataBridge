import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { assessEnvironment, freeHello, onlyPerson, placeCard, testedConfiguration, testSignature } from '../web/src/tour-logic.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-tours-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db) })
  const login = async (username: string, password: string) => (await app.request('/auth/login', { method: 'POST',
    body: JSON.stringify({ username, password }), headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } }))
    .headers.get('set-cookie')!.split(';')[0]
  const call = async (cookie: string, tenant: string, method: string, body?: unknown) => {
    const response = await app.request('/admin/tours/hello', { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json', 'X-DataBridge-Tenant': tenant, cookie } })
    return { status: response.status, json: await response.json() }
  }
  const close = async () => { apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true }) }
  return { dir, config, db, auth, apis, app, login, call, close }
}

test('tour progress is kept per user and per tenant, on the server, and is not an audited change', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    const sales = f.apis.tenants.create({ code: 'sales', name: '销售部' })
    const hr = f.apis.tenants.create({ code: 'hr', name: '人事部' })
    for (const username of ['zhangsan', 'lisi']) {
      await f.auth.createUser({ username, password: `${username}-password` })
      f.apis.tenants.addMember(sales.id, { username, role: 'ADMIN' })
    }
    f.apis.tenants.addMember(hr.id, { username: 'zhangsan', role: 'MEMBER' })
    const zhangsan = await f.login('zhangsan', 'zhangsan-password'), lisi = await f.login('lisi', 'lisi-password')

    // Accounts added after the upgrade have not started: their welcome opens by itself.
    assert.deepEqual((await f.call(zhangsan, 'sales', 'GET')).json, { tour: 'hello', status: 'NOT_STARTED', step: 0, apiId: null, updatedAt: null })
    const saved = await f.call(zhangsan, 'sales', 'PUT', { status: 'PAUSED', step: 4, apiId: 17 })
    assert.equal(saved.status, 200)
    assert.deepEqual([saved.json.status, saved.json.step, saved.json.apiId], ['PAUSED', 4, 17])
    assert.deepEqual([(await f.call(zhangsan, 'sales', 'GET')).json.status, (await f.call(zhangsan, 'sales', 'GET')).json.step], ['PAUSED', 4])
    // Another tenant of the same user, and another user of the same tenant, are untouched.
    assert.equal((await f.call(zhangsan, 'hr', 'GET')).json.status, 'NOT_STARTED')
    assert.equal((await f.call(lisi, 'sales', 'GET')).json.status, 'NOT_STARTED')
    // A member saves their own progress too.
    assert.equal((await f.call(zhangsan, 'hr', 'PUT', { status: 'SKIPPED' })).json.status, 'SKIPPED')
    assert.equal((await f.call(zhangsan, 'sales', 'GET')).json.status, 'PAUSED')

    assert.equal((await f.call(zhangsan, 'sales', 'PUT', { status: 'DONE' })).status, 400)
    assert.equal((await f.call(zhangsan, 'sales', 'PUT', { status: 'PAUSED', step: 99 })).status, 400)
    assert.equal((await f.call(zhangsan, 'sales', 'PUT', { status: 'PAUSED', apiId: 'x' })).status, 400)
    const unknown = await f.app.request('/admin/tours/other', { headers: { 'X-Requested-With': 'DataBridge', 'X-DataBridge-Tenant': 'sales', cookie: zhangsan } })
    assert.equal(unknown.status, 404)
    assert.equal((await f.app.request('/admin/tours/hello', { headers: { 'X-Requested-With': 'DataBridge', 'X-DataBridge-Tenant': 'sales' } })).status, 401)

    assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_log WHERE path LIKE '/admin/tours/%'").get()!.n, 0)
    // A deleted account takes its progress with it.
    f.auth.deleteUser('admin', 'lisi')
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM user_tour WHERE username = 'lisi'").get()!.n, 0)
  } finally { await f.close() }
})

test('accounts that exist when upgrading are not shown the welcome', async () => {
  // The same database as the release before: no tour table, one schema version back.
  const dir = mkdtempSync(join(tmpdir(), 'databridge-tours-upgrade-'))
  try {
    const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
    const first = openDb(config.dbFile), auth = new Auth(first, config)
    await auth.bootstrap()
    first.exec("INSERT INTO tenant (code, name, created_at, updated_at) VALUES ('sales', '销售部', 'now', 'now')")
    await auth.createUser({ username: 'zhangsan', password: 'zhangsan-password' })
    first.exec("INSERT INTO tenant_member (tenant_id, username, role, created_at) SELECT id, 'zhangsan', 'ADMIN', 'now' FROM tenant WHERE code = 'sales'")
    const version = Number((first.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    first.exec(`DROP TABLE user_tour; PRAGMA user_version = ${version - 1}`)
    first.close()
    const upgraded = openDb(config.dbFile)
    const rows = upgraded.prepare('SELECT t.code, u.username, u.status FROM user_tour u JOIN tenant t ON t.id = u.tenant_id ORDER BY t.code, u.username').all()
    assert.deepEqual(rows.map(row => [row.code, row.username, row.status]), [['default', 'admin', 'SKIPPED'], ['sales', 'zhangsan', 'SKIPPED']])
    upgraded.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the Hello tour picks a free name and path, and recognises "only me"', () => {
  assert.deepEqual(freeHello([], '/open/sales/'), { name: 'Hello 示例', path: '/open/sales/hello', code: 'sales_hello' })
  assert.deepEqual(freeHello([{ name: 'hello 示例', path: '/open/x', code: 'x' }, { name: 'Other', path: '/open/sales/hello_2', code: 'y' }], '/open/sales/'),
    { name: 'Hello 示例 3', path: '/open/sales/hello_3', code: 'sales_hello_3' }, 'taken by name, then by path')
  assert.deepEqual(freeHello([{ name: 'A', path: '/open/a', code: 'hello' }], '/open/'), { name: 'Hello 示例 2', path: '/open/hello_2', code: 'hello_2' }, 'taken by code')

  const rule = (staffNos: string[], extra = {}) => ({ staffNos, departments: [], employmentUnified: [], employmentLocal: [], posts: [], ...extra })
  const policy = (allow: ReturnType<typeof rule>[], enabled = true) => ({ enabled, staffBinding: '_auth_staff_code', allow, deny: [] })
  assert.equal(onlyPerson(policy([rule(['E001'])])), 'E001')
  assert.equal(onlyPerson(policy([rule(['E001'])], false)), null)
  assert.equal(onlyPerson(policy([rule(['E001', 'E002'])])), null)
  assert.equal(onlyPerson(policy([rule(['E001']), rule(['E002'])])), null)
  assert.equal(onlyPerson(policy([rule(['E001'], { posts: ['经理'] })])), null)

  const api = { mode: 'REALTIME', datasourceId: 1, sql: 'SELECT 1', params: [], auth: 'EXTERNAL', authConnectionId: 2, accessPolicy: policy([rule(['E001'])]) }
  const tested = testedConfiguration(api)
  for (const change of [{ sql: 'SELECT 2' }, { datasourceId: 3 }, { authConnectionId: 4 }, { accessPolicy: policy([rule(['E002'])]) }]) {
    assert.notEqual(testedConfiguration({ ...api, ...change }), tested, JSON.stringify(change))
  }

  // What a pass vouches for also covers the test parameters and which credential was entered (by its edit count).
  const signature = testSignature(api, '{"start_date": "2026-12-17"}', 3)
  assert.equal(testSignature(api, '{\n  "start_date": "2026-12-17"\n}', 3), signature, 'the same parameters, laid out differently')
  assert.notEqual(testSignature(api, '{"start_date": "2026-12-18"}', 3), signature, 'another test date')
  assert.notEqual(testSignature(api, '{"start_date": "2026-12-17"}', 4), signature, 'the credential was edited')
  assert.notEqual(testSignature({ ...api, params: [{ name: 'start_date', type: 'string', required: true }] }, '{"start_date": "2026-12-17"}', 3), signature, 'a parameter changed type')
  assert.ok(!signature.includes('tok-'), 'no credential in it')
})

test('the environment check says what is missing and who can put it right', () => {
  const uap = { kind: 'EXTERNAL_AUTH', name: 'UAP', owned: true, bindings: [{ name: '_auth_staff_code', type: 'string' }] }
  const ready = { connections: [uap], sources: [{ name: '业务库', enabled: true }], directory: { count: 2, usingShared: false, sharedDirectory: null } }
  const admin = { admin: true, platformAdmin: false }, member = { admin: false, platformAdmin: false }
  assert.deepEqual(assessEnvironment(ready, admin).map(item => [item.state, item.detail]), [['ok', 'UAP'], ['ok', '业务库'], ['ok', '2 人']])

  const empty = { connections: [], sources: [{ name: '旧库', enabled: false }], directory: { count: 0, usingShared: false, sharedDirectory: null } }
  assert.deepEqual(assessEnvironment(empty, admin).map(item => [item.state, item.detail, item.fix]), [
    ['missing', '尚未配置', { by: 'self', page: 'connections' }], ['missing', '数据源均已停用', { by: 'self', page: 'sources' }],
    ['missing', '尚未同步', { by: 'self', page: 'directory' }]])
  assert.deepEqual(assessEnvironment(empty, member).map(item => item.fix), [{ by: 'tenant' }, { by: 'tenant' }, { by: 'tenant' }])

  // Another tenant's shared identity service and the shared directory are the platform administrators' to fix.
  const shared = { connections: [{ ...uap, owned: false, bindings: [{ name: '_auth_level', type: 'integer' }] }], sources: [],
    directory: { count: 5, usingShared: true, sharedDirectory: { count: 0 } } }
  assert.deepEqual(assessEnvironment(shared, admin).map(item => item.fix), [{ by: 'platform' }, { by: 'self', page: 'sources' }, { by: 'platform' }])
  assert.equal(assessEnvironment(shared, admin)[0].detail, '没有文本类型的工号映射')

  // A failed request is not "not configured".
  assert.deepEqual(assessEnvironment({ sources: ready.sources }, admin).map(item => item.state), ['error', 'ok', 'error'])
})

test('the tour card sits beside its target, inside the viewport, without covering it', () => {
  const viewport = { width: 1366, height: 768 }, card = { width: 340, height: 220 }
  const overlaps = (a: { left: number; top: number; width: number; height: number }, left: number, top: number) =>
    left < a.left + a.width && left + card.width > a.left && top < a.top + a.height && top + card.height > a.top
  const inside = (left: number, top: number) => left >= 0 && top >= 0 && left + card.width <= viewport.width && top + card.height <= viewport.height
  for (const target of [
    { left: 1180, top: 20, width: 140, height: 40 }, // 创建接口, top right
    { left: 260, top: 200, width: 700, height: 120 }, // a form field with room on the right
    { left: 240, top: 500, width: 1100, height: 120 }, // full width, near the bottom
    { left: 240, top: 40, width: 1100, height: 400 }, // full width, near the top
  ]) {
    const place = placeCard(target, card, viewport)
    assert.notEqual(place.side, 'dock', JSON.stringify(target))
    assert.ok(inside(place.left, place.top), JSON.stringify(place))
    assert.ok(!overlaps(target, place.left, place.top), JSON.stringify([target, place]))
  }
  assert.equal(placeCard({ left: 260, top: 200, width: 700, height: 120 }, card, viewport).side, 'right')
  assert.equal(placeCard({ left: 1180, top: 20, width: 140, height: 40 }, card, viewport).side, 'bottom')
  // Nowhere to go: it docks in a corner, still on screen.
  const docked = placeCard({ left: 0, top: 0, width: 1366, height: 768 }, card, viewport)
  assert.equal(docked.side, 'dock')
  assert.ok(inside(docked.left, docked.top))
})
