import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Sources } from '../server/sources.ts'
import { Apis } from '../server/apis.ts'
import { Auth } from '../server/auth.ts'
import { Logs } from '../server/logs.ts'
import { createApp } from '../server/app.ts'
import { IMPACT_CHANGED, VERSION_CHANGED } from '../server/access-rules.ts'
import type { AccessRule, StaffMember } from '../server/access.ts'
import type { JsonObject } from '../server/json.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoRuleSetVersions, undoV26 } from './legacy.ts'

// Shared rule sets: one set decides many APIs, changes are confirmed against what they affect, and every version is
// kept so that a logged call leads to the rules that decided it.

const rule = (values: Partial<AccessRule> = {}) => ({ staffNos: [], departments: [], posts: [], employmentUnified: [], employmentLocal: [], ...values }) as unknown as JsonObject
const people: StaffMember[] = [
  { staffNo: '0001', name: '测试甲', department: ['甲公司', '运营部', null, '服务组'], employmentUnified: '合同制', employmentLocal: '主业', posts: ['营业员'] },
  { staffNo: '0002', name: '测试乙', department: ['乙公司', '运营部', null, null], employmentUnified: '外包制', employmentLocal: '外包', posts: ['营业员'] },
  { staffNo: '0003', name: '测试丙', department: ['甲公司', '财务部', null, null], employmentUnified: '合同制', employmentLocal: '主业', posts: ['会计'] },
]
const mapping = { staffNo: 'code', name: 'name', departments: ['d1', 'd2', 'd3', 'd4'], employmentUnified: 'e1', employmentLocal: 'e2', posts: ['p1', 'p2'] }
const verifier = { url: 'https://identity.example.invalid/verify', inputHeader: 'Authorization', successPath: 'active', successValue: true,
  bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] }
const admin = { username: 'admin', admin: true }, member = { username: 'member', admin: false }

function fixture(t: TestContext, dir = mkdtempSync(join(tmpdir(), 'databridge-rule-sets-'))) {
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), sources = new Sources(db, config), auth = new Auth(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const app = createApp({ config, db, auth, sources, apis, logs })
  const state = { staff: '0001', queries: 0 }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff: state.staff }))
  t.mock.method(apis, 'query', async () => { state.queries++; return [{ ok: true }] })
  const source = () => (db.prepare('SELECT id FROM datasource ORDER BY id LIMIT 1').get() as { id: number } | undefined)?.id
    ?? sources.save(DEFAULT_TENANT, undefined, { name: 'synthetic', host: '127.0.0.1', port: 1, database: 'synthetic', username: 'synthetic', password: 'synthetic' }).id
  const connection = () => (db.prepare("SELECT id FROM connection WHERE kind = 'EXTERNAL_AUTH' ORDER BY id LIMIT 1").get() as { id: number } | undefined)?.id
    ?? apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier }).id
  const seed = () => {
    apis.directory.save(DEFAULT_TENANT, { datasourceId: source(), sql: 'SELECT 1', mapping, scheduled: false, cron: '0 0 2 * * *', timezone: 'Asia/Shanghai', changeThreshold: 20, version: 0 })
    for (const person of people) db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (1, ?, ?)').run(person.staffNo, JSON.stringify(person))
    db.prepare("UPDATE staff_directory SET snapshot_version = 1, synced_at = '2000-01-01T00:00:00Z'").run()
  }
  const api = (code: string, accessPolicy: JsonObject, extra: JsonObject = {}) => apis.save(DEFAULT_TENANT, undefined, { name: code, code, path: `/open/${code}`,
    mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection(), datasourceId: source(), sql: 'SELECT 1 AS n', enabled: true,
    accessPolicy: { enabled: true, staffBinding: '_auth_staff', allow: [], deny: [], ...accessPolicy }, ...extra })
  const call = async (path: string, staff: string) => {
    state.staff = staff
    return (await app.request(path, { headers: { Authorization: 'synthetic-token' } })).status
  }
  let cookie: string | undefined
  /** The platform administrator's browser. */
  const browse = async (method: string, path: string, body?: unknown) => {
    if (!cookie) {
      await auth.bootstrap()
      cookie = `databridge_session=${await auth.login('admin', 'synthetic-admin-password', 'test')}`
    }
    const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Cookie: cookie, 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    const text = await response.text()
    return { status: response.status, json: text ? JSON.parse(text) : undefined }
  }
  const lastLog = () => logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id)
  return { dir, config, db, apis, logs, app, state, seed, api, call, browse, lastLog,
    async close(keep = false) { apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); if (!keep) rmSync(dir, { recursive: true, force: true }) } }
}
const code = (expected: number) => (error: unknown) => (error as { code?: number }).code === expected

test('a preview of an API\'s rule set decides by the set as it is now, as calls do, also after another editor changed it', async t => {
  const f = fixture(t); f.seed()
  try {
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ staffNos: ['0001'] })] }, admin)
    const api = f.api('orders', { ruleSetId: set.id })
    const preview = async (staffNo: string) => (await f.browse('POST', '/admin/access/preview', { policy: { enabled: true, ruleSetId: set.id }, staffNo })).json
    assert.equal((await preview('0001')).allowed, true)
    assert.equal(await f.call(api.path, '0001'), 200)
    // Another administrator takes 0001 out while the editor is still open with version 1.
    f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [rule({ staffNos: ['0002'] })], version: 1, impact: f.apis.ruleSets.get(DEFAULT_TENANT, set.id).impact }, admin)
    const after = await preview('0001')
    assert.equal(after.allowed, false)
    assert.deepEqual(after.ruleSet, { id: set.id, name: '运营部', version: 2 }, 'the preview names the version it used')
    assert.equal(await f.call(api.path, '0001'), 403)
    assert.equal((await preview('0002')).allowed, true)
    assert.equal(await f.call(api.path, '0002'), 200)
    // Rules as drafted (an API's own, or a set being edited) are previewed as sent.
    const draft = await f.browse('POST', '/admin/access/preview', { policy: { enabled: true, allow: [rule({ staffNos: ['0001'] })], deny: [] }, staffNo: '0001' })
    assert.equal(draft.json.allowed, true); assert.equal(draft.json.ruleSet, undefined)
    f.apis.save(DEFAULT_TENANT, api.id, { ...f.apis.get(DEFAULT_TENANT, api.id), accessPolicy: { enabled: true, staffBinding: '_auth_staff', allow: [rule({ posts: ['会计'] })] } } as unknown as JsonObject)
    f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, admin)
    assert.equal((await f.browse('POST', '/admin/access/preview', { policy: { enabled: true, ruleSetId: set.id }, staffNo: '0001' })).status, 404)
  } finally { await f.close() }
})

test('a change of a set in use needs the affected APIs as confirmed; they and the version are checked when it is saved', async t => {
  const f = fixture(t); f.seed()
  try {
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ staffNos: ['0001'] })] }, admin)
    assert.equal(set.impact, '', 'a set nobody uses is changed without a confirmation')
    const unused = f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [rule({ staffNos: ['0001', '0002'] })], version: 1 }, admin)
    assert.equal(unused.version, 2)

    const orders = f.api('orders', { ruleSetId: set.id })
    const finance = f.api('finance', { ruleSetId: set.id }, { mode: 'MANUAL', fields: [{ name: 'n', type: 'integer' }], datasourceId: null, sql: null, enabled: false })
    const shown = f.apis.ruleSets.get(DEFAULT_TENANT, set.id)
    assert.deepEqual(shown.apis.map(api => [api.name, api.mode, api.enabled]), [['finance', 'MANUAL', false], ['orders', 'REALTIME', true]])
    const edit = (input: JsonObject, actor = admin) => f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [rule({ posts: ['营业员'] })], ...input }, actor)
    assert.throws(() => edit({ version: 2 }), code(IMPACT_CHANGED), 'the affected APIs must be confirmed')
    assert.throws(() => edit({ version: 1, impact: shown.impact }), code(VERSION_CHANGED))
    // An API that starts serving calls while the change is being confirmed changes what it affects.
    f.apis.save(DEFAULT_TENANT, finance.id, { ...f.apis.get(DEFAULT_TENANT, finance.id), enabled: true } as unknown as JsonObject)
    assert.throws(() => edit({ version: 2, impact: shown.impact }), code(IMPACT_CHANGED))
    const latest = f.apis.ruleSets.get(DEFAULT_TENANT, set.id)
    const saved = edit({ version: 2, impact: latest.impact })
    assert.equal(saved.version, 3)
    assert.equal(await f.call(orders.path, '0002'), 200)

    // Over HTTP: the refusal carries the code the editor tells apart.
    const refused = await f.browse('PUT', `/admin/access-rule-sets/${set.id}`, { name: '运营部', allow: [rule({ posts: ['会计'] })], version: 3, impact: shown.impact })
    assert.deepEqual([refused.status, refused.json.code], [409, IMPACT_CHANGED])

    // A self-service SQL API joining makes the set an administrator's: members may neither change nor restore it.
    f.apis.save(DEFAULT_TENANT, undefined, { name: 'sql', code: 'sql', path: '/open/sql', mode: 'SQL', auth: 'EXTERNAL', authConnectionId: orders.authConnectionId,
      datasourceId: orders.datasourceId, enabled: false, accessPolicy: { enabled: true, staffBinding: '_auth_staff', ruleSetId: set.id } })
    const withSql = f.apis.ruleSets.get(DEFAULT_TENANT, set.id)
    assert.ok(withSql.apis.some(api => api.mode === 'SQL'))
    assert.throws(() => edit({ version: 3, impact: withSql.impact }, member), /租户管理员/)
    assert.throws(() => f.apis.ruleSets.restore(DEFAULT_TENANT, set.id, { fromVersion: 1, version: 3, impact: withSql.impact }, member), /租户管理员/)
    assert.throws(() => f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, member), /租户管理员/)
    assert.equal(f.apis.ruleSets.restore(DEFAULT_TENANT, set.id, { fromVersion: 1, version: 3, impact: withSql.impact }, admin).version, 4)
  } finally { await f.close() }
})

test('every version is kept read-only, restored as a new version, and stays after the set is deleted', async t => {
  const f = fixture(t); f.seed()
  try {
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', description: '第一版', allow: [rule({ staffNos: ['0001'] })] }, admin)
    const api = f.api('orders', { ruleSetId: set.id })
    await f.browse('GET', '/admin/apis') // the first account is the platform administrator's
    f.db.prepare("INSERT INTO admin (username, password_hash, created_at, updated_at) VALUES ('member', 'x', 'now', 'now')").run()
    f.apis.owners.add(api.id, 'member') // a member changes a set that only their own APIs use
    const v2 = f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部全员', description: '第二版', allow: [rule({ departments: [{ path: ['甲公司', '运营部'], descendants: true }] })],
      deny: [rule({ employmentUnified: ['外包制'] })], version: 1, impact: `${api.id}:REALTIME:1` }, member)
    assert.equal(v2.version, 2)
    const restored = f.apis.ruleSets.restore(DEFAULT_TENANT, set.id, { fromVersion: 1, version: 2, impact: v2.impact }, admin)
    assert.deepEqual([restored.version, restored.name, restored.description], [3, '运营部全员', '第二版'], 'the rules come back; the name and description stay')
    assert.deepEqual(restored.allow, [rule({ staffNos: ['0001'] })])
    assert.throws(() => f.apis.ruleSets.restore(DEFAULT_TENANT, set.id, { fromVersion: 9, version: 3, impact: v2.impact }, admin), /没有保存历史/)

    const versions = f.apis.ruleSets.versions(DEFAULT_TENANT, set.id)
    assert.deepEqual(versions.map(item => [item.version, item.action, item.changedBy, item.restoredFrom]),
      [[3, 'RESTORE', 'admin', 1], [2, 'UPDATE', 'member', null], [1, 'CREATE', 'admin', null]])
    assert.deepEqual(versions[2].apis, [], 'nobody used it when it was created')
    assert.deepEqual(versions[1].apis, [{ id: api.id, name: 'orders', mode: 'REALTIME', enabled: true }])
    assert.deepEqual([versions[1].name, versions[1].description, versions[1].deny], ['运营部全员', '第二版', [rule({ employmentUnified: ['外包制'] })]])
    assert.ok(versions.every(item => item.changedAt))
    // Read-only, in the database too.
    assert.throws(() => f.db.prepare('UPDATE access_rule_set_version SET rules = ? WHERE rule_set_id = ?').run('{}', set.id), /read-only/)
    assert.throws(() => f.db.prepare('DELETE FROM access_rule_set_version WHERE rule_set_id = ?').run(set.id), /read-only/)
    // A version is saved with its change or not at all.
    const before = f.db.prepare('SELECT count(*) AS n FROM access_rule_set_version').get()!.n
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部全员', allow: [rule({ posts: ['x'] })] }, admin), /名称已存在/)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM access_rule_set_version').get()!.n, before)

    f.apis.save(DEFAULT_TENANT, api.id, { ...f.apis.get(DEFAULT_TENANT, api.id), accessPolicy: { enabled: true, staffBinding: '_auth_staff', allow: [rule({ posts: ['会计'] })] } } as unknown as JsonObject)
    f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, admin)
    assert.throws(() => f.apis.ruleSets.get(DEFAULT_TENANT, set.id), /不存在/)
    const kept = f.apis.ruleSets.versions(DEFAULT_TENANT, set.id)
    assert.deepEqual(kept.map(item => [item.version, item.action]), [[3, 'DELETE'], [3, 'RESTORE'], [2, 'UPDATE'], [1, 'CREATE']])
    assert.equal(f.apis.ruleSets.version(DEFAULT_TENANT, set.id, 2).deny.length, 1)
    const history = (await f.browse('GET', '/admin/access-rule-sets/history')).json
    assert.deepEqual(history.map((item: { id: number; deleted: boolean; versions: number }) => [item.id, item.deleted, item.versions]), [[set.id, true, 3]])
    assert.equal((await f.browse('GET', `/admin/access-rule-sets/${set.id}/versions/2`)).json.name, '运营部全员')
    // The next set gets a new ID: a deleted set's versions never mix with another's.
    assert.ok(f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '新', allow: [rule({ posts: ['x'] })] }, admin).id > set.id)
  } finally { await f.close() }
})

test('a logged call leads to the version that decided it, after the set changed or was deleted; never to another version', async t => {
  const f = fixture(t); f.seed()
  try {
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ staffNos: ['0001'] })] }, admin)
    const api = f.api('orders', { ruleSetId: set.id })
    assert.equal(await f.call(api.path, '0002'), 403)
    const denied = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id
    assert.deepEqual(f.lastLog().request!.authorization!.ruleSet, { id: set.id, name: '运营部', version: 1 })
    const changed = f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部（新）', allow: [rule({ staffNos: ['0002'] })], version: 1, impact: `${api.id}:REALTIME:1` }, admin)
    assert.equal(await f.call(api.path, '0002'), 200)
    const allowed = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id
    f.apis.save(DEFAULT_TENANT, api.id, { ...f.apis.get(DEFAULT_TENANT, api.id), accessPolicy: { enabled: true, staffBinding: '_auth_staff', allow: [rule({ posts: ['会计'] })] } } as unknown as JsonObject)
    f.apis.ruleSets.remove(DEFAULT_TENANT, changed.id, admin)

    const then = (await f.browse('GET', `/admin/logs/${denied}/authorization-rules`)).json
    assert.deepEqual([then.name, then.version, then.allow], ['运营部', 1, [rule({ staffNos: ['0001'] })]])
    assert.equal((await f.browse('GET', `/admin/logs/${allowed}/authorization-rules`)).json.version, 2)
    // A version that was not kept (from before 2.6.0) is reported missing; the set's rules do not stand in for it.
    f.db.prepare(`UPDATE request_detail_log SET detail = ? WHERE log_id = ?`).run(JSON.stringify({ ...f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, denied).request,
      authorization: { ...f.lastLog().request!.authorization, ruleSet: { id: set.id, name: '运营部', version: 7 } } }), denied)
    const missing = await f.browse('GET', `/admin/logs/${denied}/authorization-rules`)
    assert.equal(missing.status, 404); assert.match(missing.json.message, /第 7 版没有保存历史/)
    // A call decided by an API's own rules names no set.
    assert.equal(await f.call(api.path, '0003'), 200)
    const own = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id
    assert.equal((await f.browse('GET', `/admin/logs/${own}/authorization-rules`)).status, 404)
  } finally { await f.close() }
})

test('an API can use a set and rules of its own together: any allow rule lets in, any deny rule refuses first', async t => {
  const f = fixture(t); f.seed()
  try {
    const save = (allow: JsonObject[], deny: JsonObject[], version: number, impact: string) =>
      f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow, deny, version, impact }, admin)
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ posts: ['经理'] }), rule({ staffNos: ['0001'] })] }, admin)
    const api = f.api('orders', { ruleSetId: set.id, allow: [rule({ posts: ['会计'] })] })
    assert.deepEqual([api.accessPolicy.ruleSetId, api.accessPolicy.allow, api.accessPolicy.deny], [set.id, [rule({ posts: ['会计'] })], []])
    /** The call, the preview of the same policy, and whose rule the log names. */
    const decided = async (staffNo: string) => {
      const status = await f.call(api.path, staffNo), logged = f.lastLog().request!.authorization!
      const { accessPolicy } = f.apis.get(DEFAULT_TENANT, api.id)
      const preview = (await f.browse('POST', '/admin/access/preview', { policy: accessPolicy, staffNo })).json
      assert.deepEqual([preview.allowed, preview.rule, preview.ruleSource, preview.ruleSet], [logged.allowed, logged.rule, logged.ruleSource, logged.ruleSet])
      return [status, logged.rule, logged.ruleSource]
    }
    // Rules are numbered as shown: the set's by the set, the API's own from 1.
    assert.deepEqual(await decided('0001'), [200, 'allow:2', 'RULE_SET'])
    assert.deepEqual(await decided('0003'), [200, 'allow:1', 'API'])
    assert.deepEqual(await decided('0002'), [403, null, undefined])
    assert.deepEqual(f.lastLog().request!.authorization!.ruleSet, { id: set.id, name: '运营部', version: 1 })

    // The set's deny rules hold against the API's own allow rules, from the next call on.
    save([rule({ staffNos: ['0001'] })], [rule({ staffNos: ['0003'] })], 1, `${api.id}:REALTIME:1`)
    assert.deepEqual(await decided('0003'), [403, 'deny:1', 'RULE_SET'])
    // And the API's own deny rules against the set's allow rules.
    const change = (accessPolicy: JsonObject) => f.apis.save(DEFAULT_TENANT, api.id, { ...f.apis.get(DEFAULT_TENANT, api.id), accessPolicy } as unknown as JsonObject)
    change({ enabled: true, staffBinding: '_auth_staff', ruleSetId: set.id, allow: [], deny: [rule({ posts: ['营业员'] })] })
    assert.deepEqual(await decided('0001'), [403, 'deny:1', 'API'])

    assert.throws(() => change({ enabled: true, staffBinding: '_auth_staff', ruleSetId: set.id, allow: [rule()], deny: [] }), /至少填写一个条件/)
    assert.throws(() => f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, admin), /仍被 1 个接口使用/)
    // Switched off, neither part stays: the API's own rules alone would decide without the set's deny rules.
    const off = change({ enabled: false, staffBinding: '_auth_staff', ruleSetId: set.id, allow: [rule({ posts: ['会计'] })], deny: [] })
    assert.deepEqual(off.accessPolicy, { enabled: false, staffBinding: '_auth_staff', allow: [], deny: [] })
  } finally { await f.close() }
})

test('staff numbers are looked up exactly, for a pasted list', async t => {
  const f = fixture(t); f.seed()
  try {
    const lookup = (staffNos: unknown) => f.browse('POST', '/admin/directory/members/lookup', { staffNos })
    const found = await lookup(['0002', '测试甲', '0001', '9999', '1', '000%', '0002'])
    assert.equal(found.status, 200)
    assert.deepEqual(found.json, [{ staffNo: '0001', name: '测试甲' }, { staffNo: '0002', name: '测试乙' }])
    assert.deepEqual((await lookup([])).json, [])
    assert.equal((await lookup([1])).status, 400)
    assert.equal((await lookup('0001')).status, 400)
    assert.equal((await lookup(Array.from({ length: 5001 }, (_, i) => String(i)))).status, 400)
  } finally { await f.close() }
})

test('restoring warns of what the directory no longer has', async t => {
  const f = fixture(t); f.seed()
  try {
    const result = await f.browse('POST', '/admin/access-rule-sets/compatibility', { allow: [rule({ staffNos: ['0001', '9999'],
      departments: [{ path: ['甲公司', '运营部'], descendants: true }, { path: ['甲公司', '已撤销部门'], descendants: true }], posts: ['营业员', '旧岗位'] })],
      deny: [rule({ employmentUnified: ['合同制', '临时工'], employmentLocal: ['外包'] })] })
    assert.equal(result.status, 200)
    assert.deepEqual(result.json, { directoryVersion: 1, staffNos: ['9999'], departments: [['甲公司', '已撤销部门']],
      employmentUnified: ['临时工'], employmentLocal: [], posts: ['旧岗位'] })
  } finally { await f.close() }
})

test('upgrading from 2.5.0 keeps APIs, rules, the directory, calls and data as they were; schema 29 sets get their current version only', async t => {
  const f = fixture(t); f.seed()
  let dir = f.dir
  try {
    const own = f.api('orders', { allow: [rule({ staffNos: ['0001'] })], deny: [rule({ posts: ['会计'] })] })
    const manual = f.apis.save(DEFAULT_TENANT, undefined, { name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
      fields: [{ name: 'id', type: 'string' }] })
    f.apis.createRow(DEFAULT_TENANT, manual.id, { id: 'row-1' })
    assert.equal(await f.call(own.path, '0001'), 200)
    assert.equal(await f.call(own.path, '0002'), 403)
    const snapshot = (db: typeof f.db) => Object.fromEntries(['api', 'api_row', 'staff_member', 'staff_directory', 'request_log', 'request_detail_log', 'datasource', 'connection']
      .map(table => [table, JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())]))
    undoV26(f.db)
    f.db.exec('PRAGMA user_version = 28')
    const before = snapshot(f.db)
    await f.close(true)

    const g = fixture(t, dir)
    try {
      assert.equal(g.db.prepare('PRAGMA user_version').get()!.user_version, 32)
      assert.deepEqual(snapshot(g.db), before)
      assert.equal(g.db.prepare('SELECT count(*) AS n FROM access_rule_set_version').get()!.n, 0, 'no versions are made up')
      assert.equal(await g.call(own.path, '0001'), 200)
      assert.equal(await g.call(own.path, '0003'), 403)
      assert.deepEqual((await (await g.app.request('/open/manual')).json()).data, [{ id: 'row-1' }])

      // A build of 2.6.0 before versions were kept (schema 29) had sets at version 3: only version 3 is recorded.
      const set = g.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ staffNos: ['0001'] })] }, admin)
      g.api('shared', { ruleSetId: set.id })
      undoRuleSetVersions(g.db)
      g.db.prepare("UPDATE access_rule_set SET version = 3, updated_by = 'earlier', updated_at = '2026-12-18T01:00:00.000Z'").run()
      g.db.exec('PRAGMA user_version = 29')
      await g.close(true)
      const h = fixture(t, dir)
      try {
        const versions = h.apis.ruleSets.versions(DEFAULT_TENANT, set.id)
        assert.deepEqual(versions.map(item => [item.version, item.action, item.changedBy, item.changedAt, item.apis.map(api => api.name)]),
          [[3, 'BASELINE', 'earlier', '2026-12-18T01:00:00.000Z', ['shared']]])
        assert.throws(() => h.apis.ruleSets.version(DEFAULT_TENANT, set.id, 1), /没有保存历史/)
      } finally { await h.close(true) }
    } finally { await g.close(true).catch(() => {}) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('APIs refer to sets of their own tenant only while authorization is on; a set in use is not deleted', async t => {
  const f = fixture(t); f.seed()
  try {
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '空', allow: [] }, admin), /至少需要一条允许规则/)
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ staffNos: ['0001'] })] }, member)
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [rule({ posts: ['x'] })] }, admin), /名称已存在/)
    assert.throws(() => f.apis.ruleSets.get(DEFAULT_TENANT + 1, set.id), /不存在/)
    // The API's own rules are kept beside the set it refers to, not mixed with the set's.
    const api = f.api('orders', { allow: [rule({ staffNos: ['0002'] })], ruleSetId: set.id })
    assert.deepEqual(api.accessPolicy, { enabled: true, staffBinding: '_auth_staff', allow: [rule({ staffNos: ['0002'] })], deny: [], ruleSetId: set.id })
    assert.throws(() => f.api('missing', { ruleSetId: set.id + 100 }), /不存在/)
    assert.equal(f.api('off', { enabled: false, ruleSetId: set.id }, { enabled: false }).accessPolicy.ruleSetId, undefined, 'a policy that is off uses no set')
    assert.equal(f.apis.copy(DEFAULT_TENANT, api.id).accessPolicy.ruleSetId, set.id)
    assert.throws(() => f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, admin), /仍被 2 个接口使用/)
    const listed = (await f.browse('GET', '/admin/access-rule-sets')).json
    assert.deepEqual(listed.map((item: { name: string; apis: unknown[] }) => [item.name, item.apis.length]), [['运营部', 2]])
  } finally { await f.close() }
})
