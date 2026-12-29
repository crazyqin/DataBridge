import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Audit } from '../server/audit.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoV29 } from './legacy.ts'

// Members change the APIs they own; tenant and platform administrators change all of the tenant's.

const PASSWORD = 'synthetic-password-1'
type Browse = (method: string, path: string, body?: unknown, tenant?: string) => Promise<{ status: number; json: any }>

async function fixture(dir = mkdtempSync(join(tmpdir(), 'databridge-owners-'))) {
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db), audit: new Audit(db) })
  await auth.bootstrap()
  const session = async (username: string): Promise<Browse> => {
    const cookie = `databridge_session=${await auth.login(username, PASSWORD, 'test')}`
    return async (method, path, body, tenant) => {
      const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Cookie: cookie, 'X-Requested-With': 'DataBridge', ...(tenant ? { 'X-DataBridge-Tenant': tenant } : {}) } })
      const text = await response.text()
      return { status: response.status, json: text ? JSON.parse(text) : undefined }
    }
  }
  return { dir, db, apis, sources, session, async close(keep = false) {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
    if (!keep) rmSync(dir, { recursive: true, force: true })
  } }
}

const manual = (code: string, extra: Record<string, unknown> = {}) => ({ name: code, path: `/open/${code}`, mode: 'MANUAL', auth: 'API_KEY', enabled: false,
  fields: [{ name: 'id', type: 'string' }], filters: ['id'], ...extra })

/** The default tenant with its administrator lead and the members ann, bob and cat; admin is the platform's. */
async function team(f: Awaited<ReturnType<typeof fixture>>) {
  const admin = await f.session('admin')
  for (const [username, role] of [['lead', 'ADMIN'], ['ann', 'MEMBER'], ['bob', 'MEMBER'], ['cat', 'MEMBER']]) {
    assert.equal((await admin('POST', '/admin/users', { username, password: PASSWORD })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username, role })).status, 201)
  }
  return { admin, lead: await f.session('lead'), ann: await f.session('ann'), bob: await f.session('bob'), cat: await f.session('cat') }
}
const contents = (f: { db: Awaited<ReturnType<typeof fixture>>['db'] }) => JSON.stringify(['api', 'api_owner', 'api_row', 'api_version', 'sync_log', 'access_rule_set', 'api_project']
  .map(table => f.db.prepare(`SELECT * FROM ${table}`).all()))
const lastAudit = (f: { db: Awaited<ReturnType<typeof fixture>>['db'] }) => ({ ...f.db.prepare('SELECT username, action, target, status FROM audit_log ORDER BY id DESC LIMIT 1').get() })

test('a member changes nothing of an API that others own, by any route', async () => {
  const f = await fixture()
  try {
    const { ann, bob } = await team(f)
    const own = (await ann('POST', '/admin/apis', manual('list'))).json
    assert.deepEqual([own.owners, own.editable], [['ann'], true], 'the creator owns it')
    const row = (await ann('POST', `/admin/apis/${own.id}/rows`, { id: 'a' })).json
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 's', host: '127.0.0.1', port: 1, database: 'd', username: 'u', password: 'p' }).id
    const snapshot = (await ann('POST', '/admin/apis', { name: 'snap', path: '/open/snap', mode: 'SNAPSHOT', auth: 'API_KEY', enabled: false, datasourceId: source,
      sql: 'SELECT 1 AS id', fields: [{ name: 'id', type: 'string' }], keyFields: ['id'], filters: ['id'], cron: '0 0 0 * * *', cronTimezone: 'UTC' })).json
    assert.ok(snapshot.id, JSON.stringify(snapshot))
    const orphan = f.apis.save(DEFAULT_TENANT, undefined, manual('orphan'))
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, orphan.id).owners, [])

    const before = contents(f)
    const writes = (api: { id: number }, key: string): [string, string, unknown?][] => [
      ['PUT', `/admin/apis/${api.id}`, { ...own, name: 'taken' }],
      ['PUT', `/admin/apis/${api.id}/owners`, { owners: ['bob'], expected: ['ann'] }],
      ['PATCH', '/admin/api-owners', { apiIds: [api.id], owners: ['bob'] }],
      ['POST', `/admin/apis/${api.id}/enable`], ['POST', `/admin/apis/${api.id}/disable`], ['DELETE', `/admin/apis/${api.id}`],
      ['POST', `/admin/apis/${api.id}/sync`], ['POST', `/admin/apis/${api.id}/index/rebuild`], ['DELETE', `/admin/apis/${api.id}/sort`],
      ['POST', `/admin/apis/${api.id}/rows`, { id: 'b' }], ['PUT', `/admin/apis/${api.id}/rows/${key}`, { version: 1, data: { id: 'b' } }],
      ['DELETE', `/admin/apis/${api.id}/rows/${key}?version=1`], ['PATCH', `/admin/apis/${api.id}/rows/${key}/remark`, { version: 1, remark: 'x' }],
      ['POST', `/admin/apis/${api.id}/rows/${key}/move`, { position: 1 }]]
    for (const api of [own, snapshot, orphan]) {
      for (const [method, path, body] of writes(api, row.key)) {
        const refused = await bob(method, path, body)
        assert.equal(refused.status, 403, `${method} ${path}`)
        assert.match(refused.json.message, api === orphan ? /还没有负责人.*租户管理员/ : /由 ann 负责，你只能查看/)
      }
    }
    assert.equal(contents(f), before, 'nothing was changed')
    assert.deepEqual(lastAudit(f), { username: 'bob', action: '调整行顺序', target: `接口 #${orphan.id}「orphan」 · 行 ${row.key}`, status: 403 })

    // Reading, and working on a copy, are open to every member.
    const seen = (await bob('GET', `/admin/apis/${own.id}`)).json
    assert.deepEqual([seen.owners, seen.editable], [['ann'], false])
    assert.deepEqual((await bob('GET', '/admin/apis')).json.map((api: { name: string; editable: boolean }) => [api.name, api.editable]).sort(), [['list', false], ['orphan', false], ['snap', false]])
    for (const path of ['rows', 'index', 'sync-history']) assert.equal((await bob('GET', `/admin/apis/${snapshot.id}/${path}`)).status, 200, path)
    const copy = await bob('POST', `/admin/apis/${own.id}/copy`)
    assert.deepEqual([copy.status, copy.json.owners, copy.json.editable], [201, ['bob'], true], 'a copy is its maker\'s')
    assert.equal((await ann('PUT', `/admin/apis/${copy.json.id}`, copy.json)).status, 403)
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, own.id).owners, ['ann'])
  } finally { await f.close() }
})

test('owners change their APIs, administrators all of the tenant\'s', async () => {
  const f = await fixture()
  try {
    const { admin, lead, ann, bob } = await team(f)
    for (const [name, browse, creator] of [['own', ann, ann], ['named', bob, ann], ['lead', lead, ann], ['platform', admin, ann], ['orphan', lead, null]] as [string, Browse, Browse | null][]) {
      const api = creator ? (await creator('POST', '/admin/apis', manual(name))).json : f.apis.save(DEFAULT_TENANT, undefined, manual(name))
      if (name === 'named') assert.deepEqual((await ann('PUT', `/admin/apis/${api.id}/owners`, { owners: ['ann', 'bob'], expected: ['ann'] })).json.owners, ['ann', 'bob'])
      const shown = (await browse('GET', `/admin/apis/${api.id}`)).json
      assert.equal(shown.editable, true, name)
      const saved = await browse('PUT', `/admin/apis/${api.id}`, { ...shown, name: `${name}-2` })
      assert.deepEqual([saved.status, saved.json.name, saved.json.owners], [200, `${name}-2`, shown.owners], 'saving leaves the owners as they are')
      assert.equal((await browse('POST', `/admin/apis/${api.id}/enable`)).status, 200)
      assert.equal((await browse('POST', `/admin/apis/${api.id}/disable`)).status, 200)
      const row = (await browse('POST', `/admin/apis/${api.id}/rows`, { id: 'a' })).json
      assert.equal((await browse('PUT', `/admin/apis/${api.id}/rows/${row.key}`, { version: row.version, data: { id: 'b' } })).status, 200)
      assert.equal((await browse('PATCH', `/admin/apis/${api.id}/rows/${row.key}/remark`, { version: row.version + 1, remark: 'x' })).status, 200)
      assert.equal((await browse('POST', `/admin/apis/${api.id}/index/rebuild`)).status, 200)
      assert.equal((await browse('DELETE', `/admin/apis/${api.id}`)).status, 204)
    }
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM api_owner').get()!.n, 0, 'ownership ends with the API')
  } finally { await f.close() }
})

test('self-service SQL APIs stay with administrators, whoever is named', async () => {
  const f = await fixture()
  try {
    const { lead, ann } = await team(f)
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 's', host: '127.0.0.1', port: 1, database: 'd', username: 'u', password: 'p' }).id
    const identity = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: { url: 'https://identity.example.invalid/verify',
      inputHeader: 'Authorization', successPath: 'active', successValue: true, bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] } }).id
    const sql = await lead('POST', '/admin/apis', { name: 'sql', path: '/open/sql', mode: 'SQL', auth: 'EXTERNAL', authConnectionId: identity, datasourceId: source, enabled: false,
      accessPolicy: { enabled: true, staffBinding: '_auth_staff', allow: [{ staffNos: ['1'], departments: [], posts: [], employmentUnified: [], employmentLocal: [] }], deny: [] } })
    assert.equal(sql.status, 201, JSON.stringify(sql.json))
    assert.equal((await lead('PUT', `/admin/apis/${sql.json.id}/owners`, { owners: ['ann', 'lead'], expected: ['lead'] })).status, 200)
    const seen = (await ann('GET', `/admin/apis/${sql.json.id}`)).json
    assert.deepEqual([seen.owners, seen.editable], [['ann', 'lead'], false])
    for (const [method, path] of [['PUT', ''], ['POST', '/enable'], ['POST', '/copy'], ['DELETE', '']]) assert.equal((await ann(method, `/admin/apis/${sql.json.id}${path}`, method === 'PUT' ? seen : undefined)).status, 403)
    // Nor does an owned API of another mode become one.
    const own = (await ann('POST', '/admin/apis', manual('own'))).json
    assert.equal((await ann('PUT', `/admin/apis/${own.id}`, { ...seen, version: own.version })).status, 403)
  } finally { await f.close() }
})

test('owners hand an API over, and only an administrator leaves it without any', async () => {
  const f = await fixture()
  try {
    const { admin, lead, ann, bob, cat } = await team(f)
    const api = (await ann('POST', '/admin/apis', manual('list'))).json
    assert.equal((await admin('POST', '/admin/users', { username: 'outsider', password: PASSWORD })).status, 201)
    const replace = (browse: Browse, owners: unknown, expected: unknown) => browse('PUT', `/admin/apis/${api.id}/owners`, { owners, expected })
    assert.deepEqual((await bob('GET', '/admin/api-owners')).json, ['admin', 'ann', 'bob', 'cat', 'lead'].map(username => ({ username, name: null })))
    for (const [owners, message] of [[[], /至少保留一名/], [['ann', 'nobody'], /nobody 不是当前租户的成员/], [['outsider'], /outsider 不是当前租户的成员/], ['bob', /用户名数组/], [[''], /用户名数组/], [[1], /用户名数组/]] as [unknown, RegExp][]) {
      const refused = await replace(ann, owners, ['ann'])
      assert.equal(refused.status, 400)
      assert.match(refused.json.message, message)
    }
    assert.equal((await replace(ann, ['bob', 'ann', 'bob'], ['ann'])).status, 200)
    assert.deepEqual(lastAudit(f), { username: 'ann', action: '修改接口负责人', target: `接口 #${api.id}「list」 · ann → ann、bob`, status: 200 })
    assert.equal((await replace(ann, ['ann', 'cat'], ['ann'])).status, 409, 'someone else changed them meanwhile')
    const handed = await replace(ann, ['bob'], ['ann', 'bob'])
    assert.deepEqual([handed.status, handed.json.owners, handed.json.editable], [200, ['bob'], false], 'ann gave it away')
    assert.equal((await replace(ann, ['ann'], ['bob'])).status, 403)
    assert.equal((await bob('POST', `/admin/apis/${api.id}/enable`)).status, 200)
    assert.deepEqual((await replace(lead, [], ['bob'])).json.owners, [])
    assert.equal((await bob('POST', `/admin/apis/${api.id}/disable`)).status, 403)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).enabled, true, 'changing owners changes nothing else')

    // Many at once: added to those there are; all or nothing.
    const mine = (await bob('POST', '/admin/apis', manual('mine'))).json
    const add = (browse: Browse, apiIds: unknown, owners: unknown) => browse('PATCH', '/admin/api-owners', { apiIds, owners })
    assert.equal((await add(bob, [mine.id, api.id], ['cat'])).status, 403)
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, mine.id).owners, ['bob'])
    assert.deepEqual((await add(lead, [mine.id, api.id], ['cat'])).json, { count: 2 })
    assert.deepEqual(lastAudit(f), { username: 'lead', action: '添加接口负责人', target: `cat · 接口 #${mine.id}、#${api.id}`, status: 200 })
    assert.deepEqual([mine.id, api.id].map(id => f.apis.get(DEFAULT_TENANT, id).owners), [['bob', 'cat'], ['cat']])
    assert.equal((await cat('PUT', `/admin/apis/${mine.id}`, { ...mine, name: 'by cat' })).status, 200)
    for (const [ids, owners, status] of [[[], ['cat'], 400], [[mine.id], [], 400], [[mine.id], ['nobody'], 400], [[mine.id, 9999], ['ann'], 404]] as const) assert.equal((await add(lead, ids, owners)).status, status)
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, mine.id).owners, ['bob', 'cat'])

    // Another tenant's APIs are not found, and its members are no candidates.
    assert.equal((await admin('POST', '/admin/tenants', { code: 'other', name: '其他' })).status, 201)
    assert.equal((await admin('PUT', `/admin/apis/${mine.id}/owners`, { owners: [], expected: ['bob', 'cat'] }, 'other')).status, 404)
    assert.equal((await admin('PATCH', '/admin/api-owners', { apiIds: [mine.id], owners: ['ann'] }, 'other')).status, 404)
    assert.deepEqual((await admin('GET', '/admin/api-owners', undefined, 'other')).json, [])
    // A platform administrator owns what they create without being a member, and stays while others are added.
    const outside = (await admin('POST', '/admin/apis', { ...manual('outside'), path: '/open/other/outside' }, 'other')).json
    assert.deepEqual(outside.owners, ['admin'])
    assert.equal((await admin('POST', '/admin/members', { username: 'cat', role: 'MEMBER' }, 'other')).status, 201)
    const both = await cat('PUT', `/admin/apis/${outside.id}/owners`, { owners: ['admin', 'cat'], expected: ['admin'] }, 'other')
    assert.equal(both.status, 403)
    assert.deepEqual((await admin('PUT', `/admin/apis/${outside.id}/owners`, { owners: ['admin', 'cat'], expected: ['admin'] }, 'other')).json.owners, ['admin', 'cat'])
    assert.deepEqual((await cat('PUT', `/admin/apis/${outside.id}/owners`, { owners: ['cat'], expected: ['admin', 'cat'] }, 'other')).json.owners, ['cat'])
  } finally { await f.close() }
})

test('ownership ends with the membership or the account, in that tenant only', async () => {
  const f = await fixture()
  try {
    const { admin, lead, ann, bob } = await team(f)
    assert.equal((await admin('POST', '/admin/tenants', { code: 'other', name: '其他' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'ann', role: 'MEMBER' }, 'other')).status, 201)
    const here = (await ann('POST', '/admin/apis', manual('here'), 'default')).json
    const there = (await ann('POST', '/admin/apis', { ...manual('there'), path: '/open/other/there' }, 'other')).json
    assert.equal((await ann('PUT', `/admin/apis/${here.id}/owners`, { owners: ['ann', 'bob'], expected: ['ann'] }, 'default')).status, 200)
    const owners = () => f.db.prepare('SELECT api_id, username FROM api_owner ORDER BY api_id, username').all().map(row => [row.api_id, row.username])
    assert.equal((await lead('PUT', '/admin/members/ann', { role: 'ADMIN' })).status, 200)
    assert.equal((await lead('PUT', '/admin/members/ann', { role: 'MEMBER' })).status, 200)
    assert.deepEqual(owners(), [[here.id, 'ann'], [here.id, 'bob'], [there.id, 'ann']], 'a change of role leaves them')
    assert.equal((await lead('DELETE', '/admin/members/ann')).status, 204)
    assert.deepEqual(owners(), [[here.id, 'bob'], [there.id, 'ann']])
    // Joining again does not bring them back.
    assert.equal((await lead('POST', '/admin/members', { username: 'ann', role: 'MEMBER' })).status, 201)
    assert.equal((await ann('POST', `/admin/apis/${here.id}/disable`, undefined, 'default')).status, 403)
    assert.equal((await admin('DELETE', '/admin/users/ann')).status, 204)
    assert.deepEqual(owners(), [[here.id, 'bob']])
    assert.ok(f.db.prepare('SELECT 1 FROM api WHERE id = ?').get(there.id), 'the API stays')
    assert.equal((await bob('POST', `/admin/apis/${here.id}/disable`)).status, 200)
  } finally { await f.close() }
})

test('a rule set that others\' APIs use is locked: it decides who may call them', async () => {
  const f = await fixture()
  try {
    const { lead, ann, bob } = await team(f)
    const identity = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: { url: 'https://identity.example.invalid/verify',
      inputHeader: 'Authorization', successPath: 'active', successValue: true, bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] } }).id
    const rules = (staffNo: string) => ({ allow: [{ staffNos: [staffNo], departments: [], posts: [], employmentUnified: [], employmentLocal: [] }], deny: [] })
    const set = (await ann('POST', '/admin/access-rule-sets', { name: '共用', description: '', ...rules('1') })).json
    const using = (code: string) => manual(code, { auth: 'EXTERNAL', authConnectionId: identity, accessPolicy: { enabled: true, staffBinding: '_auth_staff', ruleSetId: set.id } })
    const get = async (browse: Browse) => (await browse('GET', `/admin/access-rule-sets/${set.id}`)).json
    const save = async (browse: Browse, staffNo: string) => {
      const { version, impact } = await get(browse)
      return browse('PUT', `/admin/access-rule-sets/${set.id}`, { name: '共用', description: '', ...rules(staffNo), version, impact })
    }
    assert.equal((await get(bob)).locked, null, 'nobody uses it yet')
    assert.equal((await ann('POST', '/admin/apis', using('a'))).status, 201)
    assert.deepEqual([(await get(ann)).locked, (await get(lead)).locked], [null, null])
    assert.match((await get(bob)).locked, /不由你负责的接口（「a」）/)
    assert.equal((await save(ann, '2')).status, 200, 'only ann\'s API uses it')
    const refused = await save(bob, '3')
    assert.equal(refused.status, 403)
    assert.match(refused.json.message, /「a」.*只有租户管理员/)

    // Bob may use the set as well; from then on neither changes it alone.
    assert.equal((await bob('POST', '/admin/apis', using('b'))).status, 201)
    assert.deepEqual((await ann('GET', '/admin/access-rule-sets')).json.map((item: { locked: string }) => /「b」/.test(item.locked)), [true])
    const { version, impact } = await get(ann)
    for (const [method, path, body] of [['PUT', '', { name: '共用', description: '', ...rules('4'), version, impact }], ['POST', '/restore', { fromVersion: 1, version, impact }], ['DELETE', '', undefined]] as const) {
      for (const browse of [ann, bob]) assert.equal((await browse(method, `/admin/access-rule-sets/${set.id}${path}`, body)).status, 403, `${method} ${path}`)
    }
    assert.equal((await get(lead)).version, 2)
    assert.equal((await save(lead, '5')).status, 200)
  } finally { await f.close() }
})

test('upgrading from 2.8.0 finds the creators that are on record and still have access', async () => {
  const f = await fixture()
  try {
    const { admin, ann, bob, cat } = await team(f)
    const created = async (browse: Browse, code: string) => (await browse('POST', '/admin/apis', manual(code))).json.id as number
    const versioned = await created(ann, 'versioned'), recorded = await created(bob, 'recorded')
    const copied = (await ann('POST', `/admin/apis/${recorded}/copy`)).json.id as number
    assert.equal((await admin('POST', '/admin/members', { username: 'dan', password: PASSWORD, role: 'MEMBER' })).status, 201)
    const deleted = await created(await f.session('dan'), 'deleted')
    const platform = await created(admin, 'platform'), left = await created(cat, 'left'), leftRecorded = await created(cat, 'leftRecorded'), unknown = await created(ann, 'unknown'), late = await created(ann, 'late')
    // As if made before 2.8.0 kept versions: only the operation record tells who.
    const older = [recorded, copied, leftRecorded, unknown, late]
    const kept = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'api_version_kept'").get()!.sql as string
    f.db.exec(`DROP TRIGGER api_version_kept; DELETE FROM api_version WHERE api_id IN (${older.join(',')}); ${kept}`)
    // Their record expired; another one's was made long after the API.
    f.db.prepare("DELETE FROM audit_log WHERE target LIKE '接口 #' || ? || '「%'").run(String(unknown))
    f.db.prepare("UPDATE audit_log SET at = '2999-01-01T00:00:00.000Z' WHERE target LIKE '接口 #' || ? || '「%'").run(String(late))
    const before = JSON.stringify(f.db.prepare('SELECT * FROM api').all())
    undoV29(f.db)
    f.db.exec("DELETE FROM tenant_member WHERE username = 'cat'; DELETE FROM admin WHERE username = 'dan'")
    f.db.exec('PRAGMA user_version = 31')
    await f.close(true)
    const g = await fixture(f.dir)
    try {
      assert.equal(JSON.stringify(g.db.prepare('SELECT * FROM api').all()), before)
      const owners = Object.fromEntries(Object.entries({ versioned, recorded, copied, platform, left, leftRecorded, deleted, unknown, late }).map(([name, id]) => [name, g.apis.get(DEFAULT_TENANT, id).owners]))
      assert.deepEqual(owners, { versioned: ['ann'], recorded: ['bob'], copied: ['ann'], platform: ['admin'], left: [], leftRecorded: [], deleted: [], unknown: [], late: [] })
      assert.equal((await (await g.session('bob'))('POST', `/admin/apis/${recorded}/enable`)).status, 200)
      assert.equal((await (await g.session('ann'))('POST', `/admin/apis/${unknown}/enable`)).status, 403)
      assert.equal((await (await g.session('lead'))('PUT', `/admin/apis/${unknown}/owners`, { owners: ['ann'], expected: [] })).status, 200)
      assert.equal((await (await g.session('ann'))('POST', `/admin/apis/${unknown}/enable`)).status, 200)
    } finally { await g.close(true) }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
