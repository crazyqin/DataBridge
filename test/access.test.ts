import assert from 'node:assert/strict'
import { storedDetails } from './details.ts'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sm2 } from 'sm-crypto-v2'
import { encrypt, loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Sources } from '../server/sources.ts'
import { Apis } from '../server/apis.ts'
import { Auth } from '../server/auth.ts'
import { Logs } from '../server/logs.ts'
import { createApp } from '../server/app.ts'
import { matchesRule, validatePolicy, type StaffMember, type AccessRule, type AccessPolicy } from '../server/access.ts'
import { normalizeStaff } from '../server/directory.ts'
import type { JsonObject } from '../server/json.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

const rule = (values: Partial<AccessRule> = {}): AccessRule => ({ staffNos: [], departments: [], posts: [], employmentUnified: [], employmentLocal: [], ...values })
const policy = (allow: AccessRule[] = [], deny: AccessRule[] = []) => ({ enabled: true, staffBinding: '_auth_staff', allow, deny }) as AccessPolicy & JsonObject
const people: StaffMember[] = [
  { staffNo: '0001', name: '测试甲', department: ['甲公司', '运营部', null, '服务组'], employmentUnified: '合同制', employmentLocal: '主业', posts: ['营业员', '支局长兼片长'] },
  { staffNo: '0002', name: '测试乙', department: ['乙公司', '运营部', null, null], employmentUnified: '外包制', employmentLocal: '外包', posts: ['营业员'] },
]
const mapping = { staffNo: 'code', name: 'name', departments: ['d1', 'd2', 'd3', 'd4'], employmentUnified: 'e1', employmentLocal: 'e2', posts: ['p1', 'p2'] }
const settings = (datasourceId: number, sql = 'SELECT 1') => ({ datasourceId, sql, mapping, scheduled: false, cron: '0 0 2 * * *', timezone: 'Asia/Shanghai', changeThreshold: 20 })
const verifier = { url: 'https://identity.example.invalid/verify', inputHeader: 'Authorization', successPath: 'active', successValue: true,
  bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-access-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), sources = new Sources(db, config), auth = new Auth(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const url = new URL(process.env.TEST_PG_URL ?? 'postgres://postgres:synthetic-test-password@127.0.0.1:15439/postgres')
  const source = sources.save(DEFAULT_TENANT, undefined, { name: 'synthetic', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
  const app = createApp({ config, db, auth, sources, apis, logs })
  const seed = () => {
    apis.directory.save(DEFAULT_TENANT, { ...settings(source.id), version: 0 })
    for (const person of people) db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (1, ?, ?)').run(person.staffNo, JSON.stringify(person))
    db.prepare("UPDATE staff_directory SET snapshot_version = 1, synced_at = '2000-01-01T00:00:00Z'").run()
  }
  return { config, db, sources, auth, apis, logs, app, source, seed,
    async close() { apis.stopSchedules(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('directory normalization retains hierarchy gaps and leading zeros; merges exact job names', () => {
  const rows = [{ code: '0001', name: '测试甲', d1: '甲公司', d2: '运营部', d3: null, d4: '服务组', e1: '合同制', e2: '主业', p1: '支局长兼片长', p2: '支局长兼片长' }]
  const [person] = normalizeStaff(rows, mapping)
  assert.equal(person.staffNo, '0001'); assert.deepEqual(person.department, people[0].department)
  assert.deepEqual(person.posts, ['支局长兼片长'])
  assert.throws(() => normalizeStaff([...rows, ...rows], mapping), /重复/)
  assert.throws(() => normalizeStaff([{ ...rows[0], code: 1 }], mapping), /文本/)
  assert.throws(() => normalizeStaff([{ ...rows[0], code: ' ' }], mapping), /不能为空/)
  assert.throws(() => normalizeStaff([{ ...rows[0], d2: undefined } as unknown as JsonObject], mapping), /文本/)
  assert.throws(() => validatePolicy({ enabled: true, allow: [{}] }), /至少填写/)
  // Every mapped column is also kept by position under its parameter name, posts too, for realtime SQL.
  const [kept] = normalizeStaff([{ ...rows[0], p1: null, p2: '营业员', area: ' 0301 ' }], { ...mapping, extras: [{ name: 'post_area_id', column: 'area' }] })
  assert.deepEqual(kept.posts, ['营业员'])
  assert.deepEqual(kept.fields, { name: '测试甲', department_1: '甲公司', department_2: '运营部', department_3: null, department_4: '服务组',
    employment_unified: '合同制', employment_local: '主业', post_1: null, post_2: '营业员', post_area_id: '0301' })
  assert.throws(() => normalizeStaff(rows, { ...mapping, extras: [{ name: 'post_area_id', column: 'area' }] }), /缺少映射列 area/)
})

test('rules use AND within groups and exact full department paths, job sets and separate employment attributes', () => {
  assert.ok(matchesRule(people[0], rule({ departments: [{ path: ['甲公司', '运营部'], descendants: true }], posts: ['无匹配', '支局长兼片长'], employmentUnified: ['合同制'] })))
  assert.equal(matchesRule(people[1], rule({ departments: [{ path: ['甲公司', '运营部'], descendants: true }] })), false)
  assert.equal(matchesRule(people[0], rule({ departments: [{ path: ['甲公司', '运营部'], descendants: false }] })), false)
  assert.ok(matchesRule(people[1], rule({ departments: [{ path: ['乙公司', '运营部'], descendants: false }] })))
  assert.equal(matchesRule(people[0], rule({ posts: ['支局长'] })), false)
  assert.equal(matchesRule(people[0], rule({ employmentLocal: ['合同制'] })), false)
  assert.equal(matchesRule(people[0], rule({ staffNos: ['0001'], posts: ['装维'] })), false)
})

test('open queries and streams stop before business execution; previews, logs, copies and binding protections agree', async t => {
  const f = fixture(); f.seed()
  let staff = '0001', valid = true, authCalls = 0, forwardCalls = 0, queries = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url).startsWith(verifier.url)) { authCalls++; return Response.json({ active: valid, staff }) }
    forwardCalls++; return Response.json({ answer: 'synthetic answer' })
  })
  t.mock.method(f.apis, 'query', async () => { queries++; return [{ ok: true }] })
  t.mock.method(f.apis, 'queryPage', async () => { queries++; return { rows: [], total: 0 } })
  const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
  const base = { name: 'controlled', code: 'controlled', path: '/open/controlled', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
    datasourceId: f.source.id, sql: 'SELECT 1 AS n', enabled: true, accessPolicy: policy([rule({ staffNos: ['0001'] })]) }
  const api = f.apis.save(DEFAULT_TENANT, undefined, base)
  const call = (path = api.path) => f.app.request(path, { headers: { Authorization: 'synthetic-token' } })
  try {
    assert.equal((await call()).status, 200); assert.equal(queries, 1); assert.equal(authCalls, 1)
    staff = '0002'
    assert.equal((await call()).status, 403)
    assert.equal((await call(api.path + '?page=1&pageSize=2')).status, 403)
    assert.equal((await call(api.path + '?_auth_staff=0001')).status, 403)
    assert.equal(queries, 1)
    const denied = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0]
    const detail = f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, denied.id)
    assert.equal(detail.request!.errorStage, 'authorization')
    assert.equal(detail.request!.authorization!.staffNo, '0002')
    assert.equal(detail.request!.authorization!.policyVersion, api.version)
    staff = 'unknown'; assert.equal((await call()).status, 403)
    staff = ''; assert.equal((await call()).status, 502)
    valid = false; assert.equal((await call()).status, 401)
    valid = true; staff = '0001'
    const deniedPolicy = policy([rule({ staffNos: ['0001'] })], [rule({ posts: ['营业员'] })])
    assert.equal(f.apis.directory.decide(DEFAULT_TENANT, deniedPolicy, staff).allowed, false)
    assert.equal(f.apis.directory.decide(DEFAULT_TENANT, policy(), staff).allowed, false)
    assert.equal(f.apis.directory.decide(DEFAULT_TENANT, policy([rule({ staffNos: ['absent'] })]), 'absent').allowed, false)
    const copy = f.apis.copy(DEFAULT_TENANT, api.id)
    assert.deepEqual(copy.accessPolicy, api.accessPolicy); assert.equal(copy.enabled, false)
    assert.throws(() => f.apis.connections.save(DEFAULT_TENANT, connection.id, { name: 'identity', kind: 'EXTERNAL_AUTH', version: connection.version, config: { ...verifier, bindings: [] } }), /正被 API 使用/)
    const { accessPolicy: _policy, ...uncontrolled } = base
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, uncontrolled), /工号映射/)
    assert.throws(() => f.sources.remove(DEFAULT_TENANT, f.source.id), /人员目录/)

    await f.auth.bootstrap()
    const session = await f.auth.login('admin', 'synthetic-admin-password', 'test')
    const headers = { Cookie: `databridge_session=${session}`, 'X-Requested-With': 'DataBridge', 'X-DataBridge-Test-Credential': 'synthetic-token', 'Content-Type': 'application/json' }
    const preview = await f.app.request('/admin/access/preview', { method: 'POST', headers, body: JSON.stringify({ policy: deniedPolicy, staffNo: staff }) })
    assert.equal((await preview.json()).allowed, false)
    assert.equal((await f.app.request('/admin/directory')).status, 401)
    const deniedTest = await f.app.request('/admin/apis/test', { method: 'POST', headers, body: JSON.stringify({ api: { ...base, accessPolicy: deniedPolicy }, params: {} }) })
    assert.equal(deniedTest.status, 403); assert.equal((await deniedTest.json()).authorization.reason, '命中拒绝规则')
    assert.equal(queries, 1)

    const key = sm2.generateKeyPairHex()
    const platform = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'platform', kind: 'XINGCHEN', config: { baseUrl: 'https://agent.example.invalid/v1' } })
    for (const responseMode of ['blocking', 'streaming']) {
      const star = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: responseMode, code: responseMode, path: '/open/' + responseMode, mode: 'XINGCHEN', method: 'POST', accessPolicy: deniedPolicy,
        xingchenConnectionId: platform.id, xingchen: { appId: 'synthetic', apiKey: 'synthetic', publicKey: key.publicKey,
          staffCodeBinding: '_auth_staff', queryParam: 'q', conversationParam: 'conversation_id', responseMode, inputMappings: [] },
        params: [{ name: 'q', type: 'string', required: true }, { name: 'conversation_id', type: 'string' }] })
      assert.equal((await f.app.request(star.path, { method: 'POST', headers: { Authorization: 'synthetic-token' }, body: '{"q":"hello"}' })).status, 403)
    }
    assert.equal(forwardCalls, 0)
    for (const mode of ['MANUAL', 'SNAPSHOT']) {
      const local = f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: mode, path: '/open/' + mode, mode, fields: [{ name: 'n', type: 'integer' }],
        keyFields: ['n'], cron: '0 0 2 * * *', accessPolicy: deniedPolicy })
      assert.equal((await call(local.path)).status, 403)
    }
    assert.equal(queries, 1)
    const changed = f.apis.save(DEFAULT_TENANT, api.id, { ...api, accessPolicy: deniedPolicy } as unknown as JsonObject)
    assert.equal((await call()).status, 403)
    const updated = f.apis.save(DEFAULT_TENANT, api.id, { ...changed, accessPolicy: policy([rule({ staffNos: ['0001'] })]) } as unknown as JsonObject)
    assert.equal((await call()).status, 200)
    assert.ok(updated.version > api.version)
  } finally { await f.close() }
})

test('APIs that choose a shared rule set are decided by its current rules; a set in use stays', async t => {
  const f = fixture(); f.seed()
  let staff = '0001', queries = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff }))
  t.mock.method(f.apis, 'query', async () => { queries++; return [{ ok: true }] })
  const admin = { username: 'admin', admin: true }, member = { username: 'member', admin: false }
  // As submitted: JSON objects.
  const r = (values: Partial<AccessRule>) => rule(values) as unknown as JsonObject
  const using = (ruleSetId: number, values: Partial<AccessPolicy> = {}) => ({ ...policy(), ...values, ruleSetId }) as unknown as JsonObject
  try {
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '空', allow: [] }, admin), /至少需要一条允许规则/)
    const set = f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [r({ staffNos: ['0001'] })] }, admin)
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, undefined, { name: '运营部', allow: [r({ posts: ['营业员'] })] }, admin), /名称已存在/)
    assert.throws(() => f.apis.ruleSets.get(DEFAULT_TENANT + 1, set.id), /不存在/)

    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const base = { name: 'shared', code: 'shared', path: '/open/shared', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: f.source.id, sql: 'SELECT 1 AS n', enabled: true }
    // The API's own rules are not kept beside the set's.
    const api = f.apis.save(DEFAULT_TENANT, undefined, { ...base, accessPolicy: using(set.id, { allow: [rule({ staffNos: ['0002'] })] }) })
    assert.deepEqual(api.accessPolicy, { enabled: true, staffBinding: '_auth_staff', allow: [], deny: [], ruleSetId: set.id })
    const other = f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: 'other', path: '/open/other', accessPolicy: using(set.id) })
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: 'x', path: '/open/x', accessPolicy: using(set.id + 100) }), /不存在/)
    assert.equal(f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: 'off', path: '/open/off', enabled: false,
      accessPolicy: using(set.id, { enabled: false }) }).accessPolicy.ruleSetId, undefined, 'a policy that is off uses no set')
    assert.deepEqual(f.apis.ruleSets.get(DEFAULT_TENANT, set.id).apis.map(item => item.id).sort(), [api.id, other.id].sort())

    const call = (path = api.path) => f.app.request(path, { headers: { Authorization: 'synthetic-token' } })
    assert.equal((await call()).status, 200)
    staff = '0002'
    assert.equal((await call()).status, 403)
    const denied = f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id)
    assert.deepEqual(denied.request!.authorization!.ruleSet, { id: set.id, name: '运营部', version: 1 })
    assert.equal(denied.request!.authorization!.policyVersion, api.version)

    // A change of the set applies to every API that uses it at its next call, without saving the APIs.
    const changed = f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [r({ posts: ['营业员'] })], deny: [r({ staffNos: ['0001'] })], version: set.version }, member)
    assert.equal(changed.version, 2)
    assert.equal((await call()).status, 200)
    assert.equal((await call(other.path)).status, 200)
    staff = '0001'
    assert.equal((await call(other.path)).status, 403)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).version, api.version)
    const allowed = f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id)
    assert.equal(allowed.request!.authorization!.rule, 'deny:1')
    assert.deepEqual(allowed.request!.authorization!.ruleSet, { id: set.id, name: '运营部', version: 2 })
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [r({ posts: ['x'] })], version: 1 }, admin), /已被修改/)

    assert.throws(() => f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, admin), /仍被 2 个接口使用/)
    // Back to rules of its own: the set is no longer the API's.
    f.apis.save(DEFAULT_TENANT, other.id, { ...other, accessPolicy: policy([rule({ staffNos: ['0001'] })]) } as unknown as JsonObject)
    assert.equal((await call(other.path)).status, 200)
    assert.deepEqual(f.apis.ruleSets.get(DEFAULT_TENANT, set.id).apis.map(item => item.id), [api.id])

    // A set that a self-service SQL API uses decides who may run SQL: tenant administrators only.
    f.apis.save(DEFAULT_TENANT, undefined, { name: 'sql', code: 'sql', path: '/open/sql', mode: 'SQL', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: f.source.id, enabled: false, accessPolicy: using(set.id) })
    assert.throws(() => f.apis.ruleSets.save(DEFAULT_TENANT, set.id, { name: '运营部', allow: [r({ posts: ['x'] })], version: 2 }, member), /租户管理员/)
    assert.throws(() => f.apis.ruleSets.remove(DEFAULT_TENANT, set.id, member), /租户管理员/)

    await f.auth.bootstrap()
    const session = await f.auth.login('admin', 'synthetic-admin-password', 'test')
    const headers = { Cookie: `databridge_session=${session}`, 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' }
    const preview = await (await f.app.request('/admin/access/preview', { method: 'POST', headers,
      body: JSON.stringify({ policy: { enabled: true, ruleSetId: set.id }, staffNo: '0002' }) })).json()
    assert.equal(preview.allowed, true); assert.equal(preview.ruleSet.version, 2)
    const listed = await (await f.app.request('/admin/access-rule-sets', { headers })).json()
    assert.deepEqual(listed.map((item: { name: string; apis: unknown[] }) => [item.name, item.apis.length]), [['运营部', 2]])
    const created = await f.app.request('/admin/access-rule-sets', { method: 'POST', headers, body: JSON.stringify({ name: '临时', allow: [r({ staffNos: ['0002'] })] }) })
    assert.equal(created.status, 201)
    assert.equal((await f.app.request(`/admin/access-rule-sets/${(await created.json()).id}`, { method: 'DELETE', headers })).status, 204)
    assert.ok(queries >= 4)
  } finally { await f.close() }
})

test('Studio action policies share authorization and do not log task bodies', async t => {
  const f = fixture(); f.seed()
  let forwarded = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url).startsWith(verifier.url)) return Response.json({ active: true, staff: '0001' })
    forwarded++; return Response.json({ ok: true })
  })
  try {
    const identity = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'Studio', kind: 'DATASKILL', config: { baseUrl: 'https://studio.example.invalid', serviceToken: 'synthetic-service-token-long-enough', authConnectionId: identity.id,
      staffCodeBinding: '_auth_staff', identityProvider: 'test', enabled: true, accessPolicies: { feedback: policy([rule({ staffNos: ['0001'] })]) } } })
    const paths = [ ['POST', 'feedback'], ['POST', 'skill-check'], ['GET', 'feedback/12345678-1234-1234-1234-123456789abc'], ['POST', 'feedback/12345678-1234-1234-1234-123456789abc/withdraw'], ['GET', 'skill-download/12345678-1234-1234-1234-123456789abc'] ]
    for (const [method, path] of paths) {
      const res = await f.app.request('/open/dataskill/' + path, { method, headers: { Authorization: 'synthetic-token' }, ...(method === 'POST' ? { body: '{"task":"synthetic-private-task"}' } : {}) })
      assert.equal(res.status, path === 'feedback' ? 200 : 403)
    }
    assert.equal(forwarded, 1)
    const details = JSON.stringify(storedDetails(f.db, 'request_detail_log'))
    assert.match(details, /authorization/); assert.doesNotMatch(details, /synthetic-private-task|synthetic-token/)
  } finally { await f.close() }
})

test('a controlled API can be enabled only once the staff directory exists', async () => {
  const f = fixture()
  try {
    const identity = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const base = { name: 'open', code: 'open', path: '/open/uncontrolled', mode: 'MANUAL', auth: 'EXTERNAL', authConnectionId: identity.id,
      enabled: true, fields: [{ name: 'n', type: 'integer' }], accessPolicy: { enabled: false } }
    f.apis.save(DEFAULT_TENANT, undefined, base)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: 'new', path: '/open/new', accessPolicy: policy() }), /先成功同步/)
    assert.equal(f.apis.save(DEFAULT_TENANT, undefined, { ...base, code: 'draft', path: '/open/draft', enabled: false, accessPolicy: policy() }).enabled, false)
  } finally { await f.close() }
})

/** A directory query over fixed rows: code, name, d1–d4, e1, e2, p1, p2 and the extra column area. */
const people2 = (...rows: string[]) => `SELECT * FROM (VALUES ${rows.join(', ')}) AS t(code, name, d1, d2, d3, d4, e1, e2, p1, p2, area)`
const areaField = [{ name: 'post_area_id', column: 'area', label: '数据权限范围' }]

test('without staff authorization, identity and directory parameters work, from one lookup, as in the editor\'s test', { skip: !process.env.TEST_PG_URL }, async t => {
  const f = fixture()
  let staff = '0001', verifications = 0
  t.mock.method(globalThis, 'fetch', async () => { verifications++; return Response.json({ active: true, staff, name: '不应读取' }) })
  const directory = (query: string, extras = areaField) => f.apis.directory.save(DEFAULT_TENANT,
    { ...settings(f.source.id, query), mapping: { ...mapping, extras }, version: f.apis.directory.get(DEFAULT_TENANT).version })
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await f.app.request(path, { ...init, headers: { Authorization: 'synthetic-token', ...init.headers } })
    return { status: response.status, body: await response.json() as { data: Record<string, unknown>[]; message: string } }
  }
  try {
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH',
      config: { ...verifier, bindings: [...verifier.bindings, { name: '_auth_name', path: 'name', type: 'string' }] } })
    const base = { name: 'scoped', code: 'scoped', path: '/open/scoped', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: f.source.id, enabled: true, accessPolicy: { enabled: false, staffBinding: '_auth_staff', allow: [], deny: [] },
      sql: `SELECT :_staff_post_1 AS post_1, :_staff_post_2 AS post_2, :_staff_department_3 IS NULL AS no_level_3, :_staff_post_area_id AS area, n
        FROM generate_series(1, 3) n WHERE n = :_staff_post_area_id::numeric % 10` }
    // Saving needs a directory that has the fields and a caller's staff number mapping; not staff authorization.
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, base), /请先配置人员目录/)
    directory(people2(`('0001', '测试甲', '甲公司', '运营部', NULL, '服务组', '合同制', '主业', '营业员', '支局长兼片长', '0302')`,
      `('0002', '测试乙', '乙公司', '运营部', NULL, NULL, '外包制', '外包', NULL, '营业员', NULL)`))
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, accessPolicy: { enabled: false } }), /调用人工号映射/)
    const { accessPolicy: _policy, ...keyed } = base
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...keyed, auth: 'API_KEY' }), /外部身份验证/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, sql: 'SELECT :_staff_region' }), /人员目录没有参数 :_staff_region/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, sql: 'SELECT :_staff_no' }), /:_auth_staff/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, sql: 'SELECT :_staff_x', params: [{ name: '_staff_x', type: 'string' }] }), /人员目录提供/)
    const api = f.apis.save(DEFAULT_TENANT, undefined, base)
    assert.equal(api.accessPolicy.enabled, false)
    // Only the staff number is taken from the identity service, though the SQL does not use it.
    assert.deepEqual(f.apis.identityConfig(api)!.bindings.map(binding => binding.name), ['_auth_staff'])

    // Not synced yet: no directory, 503.
    assert.equal((await call(api.path)).status, 503)
    assert.equal((await f.apis.directory.sync(DEFAULT_TENANT)).status, 'SUCCESS')
    const first = await call(api.path)
    assert.equal(first.status, 200, first.body.message)
    assert.deepEqual(first.body.data, [{ post_1: '营业员', post_2: '支局长兼片长', no_level_3: true, area: '0302', n: 2 }])
    // An empty field is NULL and so matches nothing: no rows, not every row.
    staff = '0002'
    const empty = await call(api.path)
    assert.deepEqual([empty.status, empty.body.data], [200, []])
    // Not in the directory: refused, also without staff authorization; no staff number at all: 502.
    staff = '9999'
    assert.equal((await call(api.path)).status, 403)
    staff = ''
    assert.equal((await call(api.path)).status, 502)
    staff = '0001'
    // Callers cannot pass trusted parameters.
    const override = await call(api.path + '?_staff_post_area_id=0309')
    assert.deepEqual([override.status, override.body.message], [400, '人员目录参数由人员目录提供，不能通过请求传入'])
    assert.equal((await call(api.path + '?_auth_staff=0002')).status, 400)
    // The call log records the lookup, and as parameters only what the caller sent.
    const view = { tenantId: DEFAULT_TENANT, unrouted: true }
    const logged = f.logs.list(view, { ok: 'true' }).items.map(item => f.logs.detail(view, item.id))
      .find(detail => detail.request!.authorization?.staffNo === '0001')!
    assert.deepEqual([logged.request!.authorization!.allowed, logged.request!.authorization!.reason], [true, '未开启人员授权，按工号读取人员目录字段'])
    assert.equal(logged.request!.parameters, '{}')

    // Identity parameters work with staff authorization off, alone or together with directory fields.
    const identityOnly = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: 'me', code: 'me', path: '/open/me', sql: 'SELECT :_auth_staff AS staff',
      accessPolicy: { enabled: false } })
    assert.deepEqual((await call(identityOnly.path)).body.data, [{ staff: '0001' }])
    const both = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: 'both', code: 'both', path: '/open/both',
      sql: 'SELECT :_auth_staff AS staff, :_staff_name AS name' })
    assert.deepEqual((await call(both.path)).body.data, [{ staff: '0001', name: '测试甲' }])
    // With staff authorization on, the same lookup decides access and gives the fields.
    const controlled = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: 'controlled', code: 'controlled', path: '/open/controlled',
      sql: 'SELECT :_staff_post_area_id AS area', accessPolicy: policy([rule({ employmentLocal: ['主业'] })]) })
    assert.deepEqual((await call(controlled.path)).body.data, [{ area: '0302' }])
    staff = '0002'
    assert.equal((await call(controlled.path)).status, 403)
    staff = '0001'

    // The editor's test runs the same steps.
    await f.auth.bootstrap()
    const session = await f.auth.login('admin', 'synthetic-admin-password', 'test')
    const headers = { Cookie: `databridge_session=${session}`, 'X-Requested-With': 'DataBridge', 'X-DataBridge-Test-Credential': 'synthetic-token', 'Content-Type': 'application/json' }
    const tested = await f.app.request('/admin/apis/test', { method: 'POST', headers, body: JSON.stringify({ api: base, params: {} }) })
    const result = await tested.json() as { rows: unknown[]; authorization: { reason: string } }
    assert.deepEqual([tested.status, result.rows, result.authorization.reason], [200, [{ post_1: '营业员', post_2: '支局长兼片长', no_level_3: true, area: '0302', n: 2 }],
      '未开启人员授权，按工号读取人员目录字段'])
    const overridden = await f.app.request('/admin/apis/test', { method: 'POST', headers, body: JSON.stringify({ api: base, params: { _staff_post_area_id: '0303' } }) })
    assert.equal(overridden.status, 400)

    // A field added later has no value until the next sync; removing a used field or the mapping is refused.
    directory(people2(`('0001', '测试甲', '甲公司', '运营部', NULL, '服务组', '合同制', '主业', '营业员', '支局长兼片长', '0302')`)
      .replace('SELECT *', "SELECT *, '华东' AS region"), [...areaField, { name: 'region', column: 'region', label: '' }])
    const regional = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: 'regional', code: 'regional', path: '/open/regional', sql: 'SELECT :_staff_region AS region' })
    const stale = await call(regional.path)
    assert.deepEqual([stale.status, stale.body.message], [503, '人员目录中还没有字段 region，请重新同步人员目录'])
    const synced = await f.apis.directory.sync(DEFAULT_TENANT)
    if (synced.status === 'PENDING') f.apis.directory.force(DEFAULT_TENANT, synced.id)
    assert.deepEqual((await call(regional.path)).body.data, [{ region: '华东' }])
    assert.throws(() => directory(people2(`('0001', '测试甲', '甲公司', '运营部', NULL, '服务组', '合同制', '主业', '营业员', '支局长兼片长', '0302')`)),
      /接口「regional」.*:_staff_region/)
    assert.throws(() => f.apis.connections.save(DEFAULT_TENANT, connection.id, { name: 'identity', kind: 'EXTERNAL_AUTH', version: f.apis.connections.get(DEFAULT_TENANT, connection.id).version,
      config: { ...verifier, bindings: [] } }), /_auth_staff 正被 API 使用/)

    // :_staff_no from the 2.5.0 build before its review still gives the staff number to SQL saved with it.
    // (That build required staff authorization for them, so such an API has the staff number mapping.)
    f.db.prepare("UPDATE api SET sql_text = 'SELECT :_staff_no AS staff' WHERE id = ?").run(controlled.id)
    const legacy = await call(controlled.path)
    assert.deepEqual([legacy.status, legacy.body.message, legacy.body.data], [200, 'success', [{ staff: '0001' }]])
    assert.ok(verifications > 0)
  } finally { await f.close() }
})

test('each tenant reads the directory it chose, never another; equal staff numbers in two tenants stay apart', { skip: !process.env.TEST_PG_URL }, async t => {
  const f = fixture()
  let staff = '0001'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff }))
  const call = async (path: string) => {
    const response = await f.app.request(path, { headers: { Authorization: 'synthetic-token' } })
    return { status: response.status, body: await response.json() as { data: Record<string, unknown>[]; message: string } }
  }
  try {
    const sales = f.apis.tenants.create({ code: 'sales', name: '销售部' })
    const url = new URL(process.env.TEST_PG_URL!)
    const salesSource = f.sources.save(sales.id, undefined, { name: 'synthetic', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
    // The default tenant's directory says 0001 sees area 1; the sales tenant's own says 0001 sees area 2.
    for (const [tenant, source, rows] of [[DEFAULT_TENANT, f.source.id, `('0001', '总部甲', 'HQ', NULL, NULL, NULL, '合同制', '主业', '营业员', NULL, '1'), ('0003', '总部丙', 'HQ', NULL, NULL, NULL, '合同制', '主业', '营业员', NULL, '3')`],
      [sales.id, salesSource.id, `('0001', '销售甲', 'Sales', NULL, NULL, NULL, '合同制', '主业', '销售', NULL, '2')`]] as const) {
      f.apis.directory.save(tenant, { ...settings(source, people2(rows)), mapping: { ...mapping, extras: areaField }, version: 0 })
      assert.equal((await f.apis.directory.sync(tenant)).status, 'SUCCESS')
    }
    const api = (tenant: number, source: number, path: string) => {
      const connection = f.apis.connections.save(tenant, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
      return f.apis.save(tenant, undefined, { name: 'area', code: `area_${tenant}`, path, mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
        datasourceId: source, enabled: true, coalesce: true, accessPolicy: { enabled: false, staffBinding: '_auth_staff', allow: [], deny: [] },
        sql: 'SELECT :_staff_post_area_id AS area, :_staff_name AS name FROM pg_sleep(0.3)' })
    }
    const hq = api(DEFAULT_TENANT, f.source.id, '/open/area'), own = api(sales.id, salesSource.id, '/open/sales/area')
    // At the same time, with identical calls merged: each tenant gets its own directory's values.
    const [a, b] = await Promise.all([call(hq.path), call(own.path)])
    assert.deepEqual([a.body.data, b.body.data], [[{ area: '1', name: '总部甲' }], [{ area: '2', name: '销售甲' }]])
    // 0003 is only in the default tenant's directory: the sales tenant refuses, it does not look elsewhere.
    staff = '0003'
    assert.equal((await call(own.path)).status, 403)
    assert.deepEqual((await call(hq.path)).body.data, [{ area: '3', name: '总部丙' }])
    // Once the sales tenant chooses the shared directory, it reads that one.
    f.apis.directory.setShared(DEFAULT_TENANT, { shared: true })
    f.apis.directory.useShared(sales.id, { useShared: true })
    assert.deepEqual((await call(own.path)).body.data, [{ area: '3', name: '总部丙' }])
    staff = '0001'
    assert.deepEqual((await call(own.path)).body.data, [{ area: '1', name: '总部甲' }])
    // Switching back is checked against the fields its APIs use; the sales tenant's own directory has them.
    f.apis.directory.useShared(sales.id, { useShared: false })
    assert.deepEqual((await call(own.path)).body.data, [{ area: '2', name: '销售甲' }])
    // A shared directory without the field cannot be chosen; nor can a field in use be taken from the shared one.
    f.apis.directory.save(sales.id, { ...settings(salesSource.id, people2(`('0001', '销售甲', 'Sales', NULL, NULL, NULL, '合同制', '主业', '销售', NULL, '2')`)),
      mapping: { ...mapping, extras: areaField }, version: f.apis.directory.get(sales.id).version })
    f.apis.directory.useShared(sales.id, { useShared: true })
    assert.throws(() => f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id, people2(`('0001', '总部甲', 'HQ', NULL, NULL, NULL, '合同制', '主业', '营业员', NULL, '1')`)),
      version: f.apis.directory.get(DEFAULT_TENANT).version }, { platformAdmin: true }), /接口「area」.*:_staff_post_area_id/)
    // The parameters offered in the editor follow the directory in use, without another tenant's columns.
    const offered = f.apis.directory.parameters(sales.id)
    assert.deepEqual([offered.directory.source, offered.directory.name, offered.parameters.at(-1)], ['SHARED', '默认空间', { name: '_staff_post_area_id', label: '数据权限范围', column: null }])
  } finally { await f.close() }
})

test('a directory that is not synced gives 503, also with staff authorization on', { skip: !process.env.TEST_PG_URL }, async t => {
  const f = fixture()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff: '0001' }))
  try {
    f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id), mapping: { ...mapping, extras: areaField }, version: 0 })
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'x', code: 'x', path: '/open/x', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: f.source.id, sql: 'SELECT :_staff_post_area_id AS area', accessPolicy: { enabled: false, staffBinding: '_auth_staff', allow: [], deny: [] } })
    assert.equal(api.enabled, false)
    const response = await f.app.request(api.path, { headers: { Authorization: 'synthetic-token' } })
    assert.equal(response.status, 404) // not enabled
    assert.throws(() => f.apis.directory.authorize(DEFAULT_TENANT, policy([rule({ staffNos: ['0001'] })]), { _auth_staff: '0001' }, 1),
      (error: Error & { status?: number }) => error.status === 503 && /尚未同步/.test(error.message))
    assert.throws(() => f.apis.caller({ ...api, tenantId: DEFAULT_TENANT }, { _auth_staff: '0001' }, 1),
      (error: Error & { status?: number }) => error.status === 503)
  } finally { await f.close() }
})

test('full sync, difference quarantine, force, failed queries, config races and restarts preserve a coherent directory',
  { skip: !process.env.TEST_PG_URL }, async t => {
    const f = fixture()
    const sql = (from = 1, count = 10) => `SELECT lpad(n::text, 4, '0') AS code, 'Person ' || n AS name, 'Company'::text AS d1, 'Team'::text AS d2, NULL::text AS d3, 'Group'::text AS d4, 'Contract'::text AS e1, 'Local'::text AS e2, 'Job'::text AS p1, 'Job'::text AS p2 FROM generate_series(${from}, ${from + count - 1}) n`
    const save = (query: string, extra: JsonObject = {}) => f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id, query), version: f.apis.directory.get(DEFAULT_TENANT).version, ...extra })
    try {
      save(sql()); assert.equal((await f.apis.directory.sync(DEFAULT_TENANT)).status, 'SUCCESS')
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 10); assert.equal(f.apis.directory.get(DEFAULT_TENANT).snapshotVersion, 1)
      assert.deepEqual(f.apis.directory.members(DEFAULT_TENANT, '0001').items[0].posts, ['Job'])
      assert.throws(() => f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id, sql()), version: 0 }), /已修改/)
      save(sql(1, 9)); assert.equal((await f.apis.directory.sync(DEFAULT_TENANT)).status, 'SUCCESS')
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(sql(101, 9)); const pending = await f.apis.directory.sync(DEFAULT_TENANT)
      assert.equal(pending.status, 'PENDING'); assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      assert.equal(f.apis.directory.candidate(DEFAULT_TENANT, pending.id).total, 18)
      f.apis.directory.force(DEFAULT_TENANT, pending.id); assert.equal(f.apis.directory.members(DEFAULT_TENANT, '0101').total, 1)
      assert.throws(() => f.apis.directory.force(DEFAULT_TENANT, pending.id), /候选/)
      save(sql(1, 0)); const empty = await f.apis.directory.sync(DEFAULT_TENANT)
      assert.equal(empty.status, 'PENDING'); assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(sql(1, 100)); assert.throws(() => f.apis.directory.force(DEFAULT_TENANT, empty.id), /候选/)
      save(sql(1, 100), { maxRows: 10 }); await assert.rejects(f.apis.directory.sync(DEFAULT_TENANT), /最大行数/)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save('SELECT missing_column'); await assert.rejects(f.apis.directory.sync(DEFAULT_TENANT), /查询失败/)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save('SELECT 1 AS wrong_column WHERE false'); await assert.rejects(f.apis.directory.sync(DEFAULT_TENANT), /缺少映射列/)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(`${sql()} UNION ALL ${sql()}`); await assert.rejects(f.apis.directory.sync(DEFAULT_TENANT), /工号重复/)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(`SELECT * FROM (${sql()}) data CROSS JOIN (SELECT pg_sleep(0.2)) pause`)
      const race = f.apis.directory.sync(DEFAULT_TENANT); await assert.rejects(f.apis.directory.sync(DEFAULT_TENANT), /正在同步/)
      save(sql()); await assert.rejects(race, /已变更/)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(sql(101, 9)); await f.apis.directory.sync(DEFAULT_TENANT)
      const reopened = openDb(f.config.dbFile)
      try {
        const apis = new Apis(reopened, f.sources, f.config)
        apis.directory.start(); assert.equal(apis.directory.get(DEFAULT_TENANT).count, 9); apis.stopSchedules()
      } finally { reopened.close() }
      const preview = await f.apis.directory.preview(DEFAULT_TENANT, settings(f.source.id, sql(1, 30)))
      assert.equal(preview.rows.length, 20); assert.equal(preview.truncated, true); assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 9)
      save(sql(101, 9).replace("'Job'::text AS p1", "'New role'::text AS p1"))
      assert.equal((await f.apis.directory.sync(DEFAULT_TENANT)).status, 'SUCCESS')
      assert.ok(f.apis.directory.members(DEFAULT_TENANT, '0101').items[0].posts.includes('New role'))
      save(sql(1, 0)); const clear = await f.apis.directory.sync(DEFAULT_TENANT)
      f.apis.directory.force(DEFAULT_TENANT, clear.id)
      assert.equal(f.apis.directory.get(DEFAULT_TENANT).count, 0)
      assert.equal(f.apis.directory.decide(DEFAULT_TENANT, policy([rule({ staffNos: ['0101'] })]), '0101').allowed, false)
      assert.throws(() => f.apis.directory.validate(DEFAULT_TENANT, { ...settings(f.source.id, sql()), cron: 'invalid' }), /Cron/)
    } finally { await f.close() }
  })
