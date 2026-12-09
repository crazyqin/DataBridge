import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Audit } from '../server/audit.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

describe('users and operation records', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'databridge-users-'))
  const config = loadConfig({ DATA_DIR: dataDir, WEB_DIR: join(dataDir, 'none') })
  const db = openDb(config.dbFile)
  const auth = new Auth(db, config)
  const sources = new Sources(db, config)
  const apis = new Apis(db, sources, config)
  const audit = new Audit(db)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db), audit })
  const initialFile = (await auth.bootstrap())!

  async function call(cookie: string, method: string, path: string, body?: unknown) {
    const response = await app.request(path, {
      method,
      headers: { 'X-Requested-With': 'DataBridge', cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, json: text ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
  }
  const signIn = async (username: string, password: string) => (await call('', 'POST', '/auth/login', { username, password })).cookie
  const records = () => audit.list(null, {}).items.reverse().map(({ username, action, target, ok }) => ({ username, action, target, ok }))

  after(async () => {
    apis.stopSchedules()
    await sources.closeAll()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  test('platform administrators share the same rights and every operation names who did it', async () => {
    const admin = await signIn('admin', readFileSync(initialFile, 'utf8').trim())
    assert.ok(admin)
    assert.equal((await call(admin, 'POST', '/admin/users', { username: 'alice', password: 'short' })).status, 400)
    assert.equal((await call(admin, 'POST', '/admin/users', { username: 'alice', password: 'alice-password-1', platformAdmin: true })).status, 201)
    assert.equal((await call(admin, 'POST', '/admin/users', { username: 'ALICE', password: 'alice-password-1' })).status, 409)
    assert.deepEqual((await call(admin, 'GET', '/admin/users')).json.map((user: { username: string }) => user.username), ['admin', 'alice'])

    assert.equal(await signIn('alice', 'wrong-password'), '')
    const alice = await signIn('alice', 'alice-password-1')
    const key = (await call(alice, 'POST', '/admin/keys', { name: 'CRM', apiIds: [] })).json
    assert.equal((await call(alice, 'DELETE', `/admin/keys/${key.id}`)).status, 204)
    assert.equal((await call(alice, 'DELETE', '/admin/users/alice')).status, 400, 'nobody can delete themselves')
    // Platform administrators are equal: alice can manage the account that created her.
    assert.equal((await call(alice, 'PUT', '/admin/users/admin/password', { password: 'admin-password-2' })).status, 204)
    assert.equal(existsSync(initialFile), false, 'the initial password file is stale once the password is reset')
    assert.equal((await call(admin, 'GET', '/admin/users')).status, 401, 'a reset ends the user\'s sessions')

    const again = await signIn('admin', 'admin-password-2')
    assert.equal((await call(again, 'DELETE', '/admin/users/alice')).status, 204)
    assert.equal((await call(alice, 'GET', '/admin/users')).status, 401, 'a deleted user is signed out')
    await call(again, 'POST', '/auth/logout')

    assert.deepEqual(records(), [
      { username: 'admin', action: '登录', target: null, ok: true },
      { username: 'admin', action: '新增用户', target: null, ok: false },
      { username: 'admin', action: '新增用户', target: '用户 alice', ok: true },
      { username: 'admin', action: '新增用户', target: null, ok: false },
      { username: 'alice', action: '登录', target: null, ok: false },
      { username: 'alice', action: '登录', target: null, ok: true },
      { username: 'alice', action: '创建调用密钥', target: `调用密钥 #${key.id}「CRM」`, ok: true },
      { username: 'alice', action: '吊销调用密钥', target: `调用密钥 #${key.id}「CRM」`, ok: true },
      { username: 'alice', action: '删除用户', target: '用户 alice', ok: false },
      { username: 'alice', action: '重置用户密码', target: '用户 admin', ok: true },
      { username: 'admin', action: '登录', target: null, ok: true },
      { username: 'admin', action: '删除用户', target: '用户 alice', ok: true },
      { username: 'admin', action: '退出登录', target: null, ok: true },
    ])
    const failed = audit.list(null, { username: 'alice' }).items.find(item => item.action === '删除用户')!
    assert.equal(failed.error, '不能删除当前登录的用户')
    assert.equal(failed.status, 400)
  })
})
