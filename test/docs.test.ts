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
import { DEFAULT_TENANT } from '../server/tenants.ts'

test("API documentation describes a tenant's enabled APIs to signed-in members only, without settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-docs-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db) })
  try {
    await auth.bootstrap()
    const sales = apis.tenants.create({ code: 'sales', name: '销售部' })
    await auth.createUser({ username: 'carol', password: 'carol-password-1' })
    apis.tenants.addMember(sales.id, { username: 'carol', role: 'MEMBER' })
    const source = sources.save(sales.id, undefined, { name: 'crm', host: '127.0.0.1', port: 1, database: 'crm', username: 'crm', password: 'secret-db-password' })
    const uap = apis.connections.save(sales.id, undefined, { name: 'UAP', kind: 'EXTERNAL_AUTH', config: { url: 'https://uap.example.invalid/verify',
      inputHeader: 'X-Token', inputPrefix: 'Bearer ', headers: { 'X-Service-Key': 'secret-service-key' }, successPath: 'active', successValue: true,
      bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] } })
    apis.save(sales.id, undefined, { name: '订单查询', code: 'orders', path: '/open/sales/orders', method: 'GET', auth: 'API_KEY', mode: 'REALTIME',
      datasourceId: source.id, sql: 'SELECT * FROM secret_orders WHERE id = :id', params: [{ name: 'id', type: 'integer', required: true }], enabled: true })
    apis.save(sales.id, undefined, { name: '客户', code: 'customers', path: '/open/sales/customers', method: 'POST', auth: 'EXTERNAL', authConnectionId: uap.id,
      accessPolicy: { enabled: false }, mode: 'MANUAL', fields: [{ name: 'name', type: 'string' }, { name: 'since', type: 'date' }], filters: ['name'], enabled: true })
    apis.save(sales.id, undefined, { name: '草稿', code: 'draft', path: '/open/sales/draft', mode: 'MANUAL', auth: 'PUBLIC', fields: [{ name: 'x', type: 'string' }], enabled: false })
    apis.save(DEFAULT_TENANT, undefined, { name: '总部', code: 'hq', path: '/open/hq', mode: 'MANUAL', auth: 'PUBLIC', fields: [{ name: 'x', type: 'string' }], enabled: true })

    assert.equal((await app.request('/admin/api-docs', { headers: { 'X-DataBridge-Tenant': 'sales' } })).status, 401)
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'carol', password: 'carol-password-1' }),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const response = await app.request('http://databridge.example/admin/api-docs', { headers: { 'X-Requested-With': 'DataBridge', 'X-DataBridge-Tenant': 'sales', cookie } })
    assert.equal(response.status, 200)
    const doc = await response.json()
    const text = JSON.stringify(doc)

    assert.equal(doc.info.title, '销售部 接口文档')
    assert.deepEqual(doc.servers, [{ url: 'http://databridge.example' }])
    assert.deepEqual(Object.keys(doc.paths), ['/open/sales/customers', '/open/sales/orders'], 'enabled APIs of this tenant only')
    for (const secret of ['secret_orders', 'secret-db-password', 'secret-service-key', 'uap.example', '_auth_staff']) assert.ok(!text.includes(secret), secret)

    const orders = doc.paths['/open/sales/orders'].get
    assert.deepEqual(orders.security, [{ apiKey: [] }])
    assert.deepEqual(orders.parameters.map((p: { name: string; in: string; required: boolean }) => [p.name, p.in, p.required]),
      [['id', 'query', true], ['page', 'query', false], ['pageSize', 'query', false]])
    const customers = doc.paths['/open/sales/customers'].post
    const scheme = Object.keys(customers.security[0])[0]
    assert.equal(doc.components.securitySchemes[scheme].name, 'X-Token')
    assert.match(doc.components.securitySchemes[scheme].description, /Bearer /)
    const body = customers.requestBody.content['application/json'].schema
    assert.deepEqual(Object.keys(body.properties), ['name', 'page', 'pageSize'])
    assert.deepEqual(customers.responses[200].content['application/json'].schema.properties.data.items.properties.since.format, 'date')
  } finally {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
