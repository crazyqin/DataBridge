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

test('a tenant is opened in one step with a new administrator account, or not at all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-onboarding-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db) })
  const call = async (method: string, path: string, body: unknown, cookie = '') => {
    const response = await app.request(path, { method, body: JSON.stringify(body),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json', cookie } })
    return { status: response.status, json: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
  }
  try {
    await auth.bootstrap()
    const admin = (await call('POST', '/auth/login', { username: 'admin', password: 'synthetic-admin-password' })).cookie
    const tenant = { code: 'sales', name: '销售部', newAdmin: { username: 'zhangsan', password: 'zhangsan-password' } }

    // Nothing is created when the account cannot be: a taken name or a short password leaves no tenant behind.
    assert.equal((await call('POST', '/admin/tenants', { ...tenant, newAdmin: { username: 'ADMIN', password: 'long-enough-password' } }, admin)).status, 409)
    assert.equal((await call('POST', '/admin/tenants', { ...tenant, newAdmin: { username: 'zhangsan', password: 'short' } }, admin)).status, 400)
    assert.deepEqual(apis.tenants.list().map(t => t.code), ['default'])
    // Nor the account when the tenant cannot be.
    assert.equal((await call('POST', '/admin/tenants', { ...tenant, code: 'dataskill' }, admin)).status, 400)
    assert.deepEqual(auth.listUsers().map(user => user.username), ['admin'])

    assert.equal((await call('POST', '/admin/tenants', tenant, admin)).status, 201)
    const signedIn = await call('POST', '/auth/login', { username: 'zhangsan', password: 'zhangsan-password' })
    assert.deepEqual(signedIn.json.tenants.map((t: { code: string; role: string }) => [t.code, t.role]), [['sales', 'ADMIN']])
    assert.equal(signedIn.json.platformAdmin, false, 'a tenant administrator, not a platform administrator')
  } finally {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
