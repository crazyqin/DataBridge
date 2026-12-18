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
  assert.deepEqual(kept.fields, { no: '0001', name: '测试甲', department_1: '甲公司', department_2: '运营部', department_3: null, department_4: '服务组',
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

test('realtime SQL reads fields of the caller\'s directory record as :_staff_ parameters', { skip: !process.env.TEST_PG_URL }, async t => {
  const f = fixture()
  let staff = '0001'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff }))
  const directory = (extras: { name: string; column: string }[], query = `SELECT * FROM (VALUES
      ('0001', '测试甲', '甲公司', '运营部', NULL, '服务组', '合同制', '主业', '营业员', '支局长兼片长', '0301'),
      ('0002', '测试乙', '乙公司', '运营部', NULL, NULL, '外包制', '外包', NULL, '营业员', NULL))
      AS t(code, name, d1, d2, d3, d4, e1, e2, p1, p2, area)`) =>
    f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id, query), mapping: { ...mapping, extras }, version: f.apis.directory.get(DEFAULT_TENANT).version })
  const call = async (path: string) => {
    const response = await f.app.request(path, { headers: { Authorization: 'synthetic-token' } })
    return { status: response.status, body: await response.json() as { data: Record<string, unknown>[]; message: string } }
  }
  try {
    // Records synced before 2.5.0 have no fields: such a directory gives no values until it is synced again.
    f.seed()
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const base = { name: 'scoped', code: 'scoped', path: '/open/scoped', mode: 'REALTIME', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: f.source.id, enabled: true, accessPolicy: policy([rule({ employmentLocal: ['主业', '外包'] })]),
      sql: `SELECT :_staff_no AS no, :_staff_post_1 AS post_1, :_staff_post_2 AS post_2, :_staff_department_3 IS NULL AS no_level_3,
        :_staff_post_area_id AS area, :_staff_post_area_id::int + 1 AS next_area, n FROM generate_series(1, 3) n
        WHERE :_staff_post_area_id IS NULL OR n <= :_staff_post_area_id::int % 10` }
    // A field the directory does not have, an API without staff authorization, and a request parameter in the namespace.
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, base), /人员目录没有参数 :_staff_post_area_id/)
    directory([{ name: 'post_area_id', column: 'area' }])
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, accessPolicy: { enabled: false } }), /开启人员授权/)
    const { accessPolicy: _policy, ...unauthorized } = base
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...unauthorized, auth: 'API_KEY' }), /外部身份验证/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, sql: 'SELECT :_staff_x', params: [{ name: '_staff_x', type: 'string' }] }), /人员目录提供/)
    assert.throws(() => f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id), mapping: { ...mapping, extras: [{ name: 'post_1', column: 'area' }] }, version: 1 }), /固定字段/)
    const api = f.apis.save(DEFAULT_TENANT, undefined, base)
    const stale = await call(api.path)
    assert.equal(stale.status, 503)
    assert.match(stale.body.message, /请同步人员目录/)

    // The first sync after the upgrade adds the fields without reporting everyone as changed.
    assert.equal((await f.apis.directory.sync(DEFAULT_TENANT)).status, 'SUCCESS')
    assert.deepEqual(f.apis.directory.history(DEFAULT_TENANT).items[0].summary.updated, 0)
    const first = await call(api.path)
    assert.equal(first.status, 200)
    assert.deepEqual(first.body.data, [{ no: '0001', post_1: '营业员', post_2: '支局长兼片长', no_level_3: true, area: '0301', next_area: 302, n: 1 }])
    assert.equal((await call(api.path + '?page=1&pageSize=10')).body.data.length, 1)
    // A caller may not pass them, and each caller gets their own; an empty field is NULL.
    assert.equal((await call(api.path + '?_staff_post_area_id=0309')).status, 400)
    staff = '0002'
    const second = await call(api.path)
    assert.equal(second.status, 200)
    assert.deepEqual(second.body.data.map(row => [row.post_1, row.post_2, row.area, row.n]), [[null, '营业员', null, 1], [null, '营业员', null, 2], [null, '营业员', null, 3]])
    staff = '9999'
    assert.equal((await call(api.path)).status, 403)

    // The editor lists them; a field an API uses cannot be taken away, by the settings or by switching directories.
    const parameters = f.apis.directory.parameters(DEFAULT_TENANT)
    assert.deepEqual(parameters.at(-1), { name: '_staff_post_area_id', column: 'area' })
    assert.equal(parameters.length, 11)
    assert.throws(() => directory([]), /接口「scoped」.*:_staff_post_area_id/)
    assert.throws(() => f.apis.directory.save(DEFAULT_TENANT, { ...settings(f.source.id), mapping: { ...mapping, posts: ['p1'], extras: [{ name: 'post_area_id', column: 'area' }] },
      version: f.apis.directory.get(DEFAULT_TENANT).version }), /:_staff_post_2/)
    const other = f.apis.tenants.create({ code: 'other', name: '其他' })
    f.db.prepare("INSERT INTO staff_directory (tenant_id, config, snapshot_version, shared) VALUES (?, ?, 1, 1)").run(other.id,
      encrypt(f.config.secretKey, JSON.stringify({ ...settings(f.source.id), mapping })))
    assert.throws(() => f.apis.directory.useShared(DEFAULT_TENANT, { useShared: true }), /:_staff_post_area_id/)
    // A field added to the settings has no value until the next sync.
    directory([{ name: 'post_area_id', column: 'area' }, { name: 'region', column: 'd1x' }], `SELECT *, d1 AS d1x FROM (VALUES
      ('0001', '测试甲', '甲公司', '运营部', NULL, '服务组', '合同制', '主业', NULL, '营业员', '0301')) AS t(code, name, d1, d2, d3, d4, e1, e2, p1, p2, area)`)
    const regional = f.apis.save(DEFAULT_TENANT, undefined, { ...base, name: 'regional', code: 'regional', path: '/open/regional', sql: 'SELECT :_staff_region AS region' })
    staff = '0001'
    assert.equal((await call(regional.path)).status, 503)
    const synced = await f.apis.directory.sync(DEFAULT_TENANT)
    f.apis.directory.force(DEFAULT_TENANT, synced.id)
    assert.deepEqual((await call(regional.path)).body.data, [{ region: '甲公司' }])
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
