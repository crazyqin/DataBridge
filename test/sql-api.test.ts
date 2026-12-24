import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Sources } from '../server/sources.ts'
import { Apis } from '../server/apis.ts'
import { Auth } from '../server/auth.ts'
import { Logs } from '../server/logs.ts'
import { createApp } from '../server/app.ts'
import { checkQuery, loggedSql } from '../server/sql.ts'
import { SqlSlots, type SqlLimits } from '../server/slots.ts'
import { nextBatchSize } from '../server/query.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

const PG_URL = process.env.TEST_PG_URL
const verifier = { url: 'https://identity.example.invalid/verify', inputHeader: 'Authorization', successPath: 'active', successValue: true,
  bindings: [{ name: '_auth_staff', path: 'staff', type: 'string' }] }
const policy = { enabled: true, staffBinding: '_auth_staff', allow: [{ staffNos: ['0001', '0002'], departments: [], posts: [], employmentUnified: [], employmentLocal: [] }], deny: [] }

test('only one query statement is accepted, wherever semicolons and keywords hide', () => {
  for (const sql of ['SELECT 1', ' (select 1)', 'with a as (select 1) select * from a', 'VALUES (1)', 'TABLE t', 'show search_path',
    'EXPLAIN ANALYZE SELECT 1', '-- note\nSELECT 1;', '/* a; b */ SELECT 1 ; -- trailing', "SELECT ';insert', $$ ; $$, $x$;$x$", 'SELECT $1', 'SELECT :name, a[1:2]']) {
    assert.doesNotThrow(() => checkQuery(sql), sql)
  }
  for (const [sql, message] of [['INSERT INTO t VALUES (1)', /只允许查询语句/], ['SELECT 1; SELECT 2', /一条语句/], ['SELECT 1; DELETE FROM t', /一条语句/],
    ['SET TRANSACTION READ WRITE', /只允许查询语句/], ['COMMIT', /只允许查询语句/], ['', /不能为空/], ["SELECT 'open", /没有闭合/]] as const) {
    assert.throws(() => checkQuery(sql), message, sql)
  }
})

test('SQL slots limit each database, tenant and person, queue in order and give up after the wait', async () => {
  let limits: SqlLimits = { database: 2, tenant: 2, user: 1, queueSeconds: 0.2, queueMax: 2 }
  const slots = new SqlSlots(() => limits)
  const a = { databaseKey: 'db1', tenantId: 1, user: 'a' }, b = { ...a, user: 'b' }, c = { ...a, user: 'c' }
  const releaseA = await slots.acquire(a)
  const releaseB = await slots.acquire(b)
  // The database is full: c waits, and a second call of a waits for both its own and the database's count.
  const waitingC = slots.acquire(c)
  const waitingA = slots.acquire(a)
  await assert.rejects(slots.acquire({ ...c, user: 'd' }), (error: { status: number }) => error.status === 503) // queue full
  assert.deepEqual(slots.usage().get('db1'), { running: 2, waiting: 2 })
  releaseB()
  const releaseC = await waitingC // earlier caller first
  releaseA()
  const releaseA2 = await waitingA
  releaseC(); releaseA2(); releaseA2() // releasing twice has no effect

  // A full queue for one database turns away only calls that would have to wait, not calls to another database.
  const heldA = await slots.acquire(a), heldB = await slots.acquire(b)
  const queuedC = slots.acquire(c), queuedD = slots.acquire({ ...c, user: 'd' })
  await assert.rejects(slots.acquire({ ...c, user: 'e' }), (error: { status: number }) => error.status === 503)
  const elsewhere = await slots.acquire({ databaseKey: 'db2', tenantId: 2, user: 'x' })
  elsewhere()
  await assert.rejects(queuedC, (error: { status: number }) => error.status === 503) // the wait is over
  await assert.rejects(queuedD, (error: { status: number }) => error.status === 503)
  heldA(); heldB()
  assert.equal(slots.usage().size, 0)

  // Another database is not held up by a full one; the wait ends with 503.
  const held = await slots.acquire(a)
  const other = await slots.acquire({ ...a, databaseKey: 'db2', tenantId: 2 })
  await assert.rejects(slots.acquire(a), (error: { status: number }) => error.status === 503)
  other()

  // A raised limit applies to waiting calls at once.
  limits = { ...limits, queueSeconds: 5 }
  const waiting = slots.acquire(a)
  limits = { ...limits, user: 2 }
  slots.pump()
  const second = await waiting
  second(); held()

  // A caller that goes away leaves the queue.
  const first = await slots.acquire(a), firstToo = await slots.acquire(a)
  const controller = new AbortController()
  const leaving = slots.acquire(a, controller.signal)
  controller.abort()
  await assert.rejects(leaving, (error: { status: number }) => error.status === 499)
  assert.deepEqual(slots.usage().get('db1'), { running: 2, waiting: 0 })
  first(); firstToo()
})

test('an aborted caller gets no slot and does not wait in the queue', async () => {
  const slots = new SqlSlots(() => ({ database: 1, tenant: 1, user: 1, queueSeconds: 5, queueMax: 10 }))
  const caller = { databaseKey: 'db', tenantId: 1, user: 'a' }
  const gone = AbortSignal.abort()
  await assert.rejects(slots.acquire(caller, gone), (error: { status: number }) => error.status === 499) // a slot was free
  assert.equal(slots.usage().size, 0)
  const held = await slots.acquire(caller)
  const started = Date.now()
  await assert.rejects(slots.acquire(caller, gone), (error: { status: number }) => error.status === 499) // no slot: not queued either
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(slots.usage().get('db'), { running: 1, waiting: 0 })
  held()
})

test('rows are fetched in batches sized to the result limit and the average row so far', () => {
  const MB = 1024 * 1024
  const limits = { maxRows: 200, maxBytes: 10 * MB, maxRowBytes: 2 * MB }
  // First: as many rows as fit at the largest allowed size.
  assert.equal(nextBatchSize({ rows: 0, bytes: 0 }, limits), 5)
  assert.equal(nextBatchSize({ rows: 0, bytes: 0 }, { ...limits, maxRowBytes: 10 * MB }), 1)
  // Small rows: up to maxRows + 1 (to tell whether more exist), at most 1000 per round trip.
  assert.equal(nextBatchSize({ rows: 5, bytes: 500 }, limits), 196)
  assert.equal(nextBatchSize({ rows: 5, bytes: 500 }, { ...limits, maxRows: 10_000 }), 1000)
  // Large rows: what the remaining size allows, plus the row that would cross it.
  assert.equal(nextBatchSize({ rows: 5, bytes: 5 * MB }, limits), 6)
  assert.equal(nextBatchSize({ rows: 9, bytes: 9.5 * MB }, limits), 1)
  assert.equal(nextBatchSize({ rows: 200, bytes: 1000 }, limits), 1)
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-sql-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), sources = new Sources(db, config), auth = new Auth(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const app = createApp({ config, db, auth, sources, apis, logs })
  const seed = (datasourceId: number) => {
    apis.directory.save(DEFAULT_TENANT, { datasourceId, sql: 'SELECT 1', scheduled: false, cron: '0 0 2 * * *', timezone: 'Asia/Shanghai', changeThreshold: 20,
      mapping: { staffNo: 'code', name: 'name', departments: ['d1'], employmentUnified: 'e1', employmentLocal: 'e2', posts: ['p1'] }, version: 0 })
    for (const staffNo of ['0001', '0002', '0003']) {
      db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (1, ?, ?)').run(staffNo,
        JSON.stringify({ staffNo, name: staffNo, department: ['公司'], employmentUnified: null, employmentLocal: null, posts: [] }))
    }
    db.prepare("UPDATE staff_directory SET snapshot_version = 1, synced_at = '2000-01-01T00:00:00Z'").run()
  }
  async function session(username: string, password: string) {
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => {
      const response = await app.request(path, { method, signal, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'X-Requested-With': 'DataBridge', cookie, 'Content-Type': 'application/json', ...headers } })
      const text = await response.text()
      return { status: response.status, json: text ? JSON.parse(text) : undefined }
    }
  }
  return { config, db, sources, auth, apis, logs, app, seed, session,
    async close() { apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('an SQL API needs a caller identity and an access policy, and only tenant administrators configure one', async t => {
  const f = fixture()
  let verifying: (() => void) | undefined
  t.mock.method(globalThis, 'fetch', async () => { verifying?.(); return Response.json({ active: true, staff: '0001' }) })
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: '127.0.0.1', port: 5432, database: 'x', username: 'x', password: 'x' })
    f.seed(source.id)
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const base = { name: 'sql', code: 'sql', path: '/open/sql', mode: 'SQL', auth: 'EXTERNAL', authConnectionId: connection.id, datasourceId: source.id, accessPolicy: policy }
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, auth: 'API_KEY', accessPolicy: { enabled: false } }), /外部身份验证/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, accessPolicy: { enabled: false } }), /人员授权/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, timeoutSeconds: 301 }), /请求超时/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, maxRows: 10_001 }), /最大行数/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, searchPath: 'a; drop' }), /search_path/)
    const api = f.apis.save(DEFAULT_TENANT, undefined, { ...base, method: 'GET', searchPath: 'dw, "Mixed Case", public' })
    assert.deepEqual([api.method, api.timeoutSeconds, api.maxRows, api.searchPath, api.sql], ['POST', 60, 1000, 'dw, "Mixed Case", public', null])
    assert.equal(f.apis.copy(DEFAULT_TENANT, api.id).searchPath, api.searchPath)

    await f.auth.bootstrap()
    const admin = await f.session('admin', 'synthetic-admin-password')
    assert.equal((await admin('POST', '/admin/users', { username: 'member', password: 'member-password-1' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'member', role: 'MEMBER' })).status, 201)
    const member = await f.session('member', 'member-password-1')
    assert.equal((await member('POST', '/admin/apis', { ...base, path: '/open/sql2', code: 'sql2', name: 'sql2' })).status, 403)
    const current = (await member('GET', `/admin/apis/${api.id}`)).json
    assert.equal((await member('PUT', `/admin/apis/${api.id}`, { ...current, mode: 'REALTIME', sql: 'SELECT 1' })).status, 403)
    for (const action of ['enable', 'disable', 'copy']) assert.equal((await member('POST', `/admin/apis/${api.id}/${action}`)).status, 403)
    assert.equal((await member('DELETE', `/admin/apis/${api.id}`)).status, 403)
    assert.equal((await member('POST', '/admin/apis/test', { api: base, params: { sql: 'SELECT 1' } })).status, 403)
    assert.equal((await member('GET', '/admin/sql-settings')).status, 403)
    // A member still sees the API and can file it in a project.
    assert.equal((await member('GET', '/admin/apis')).json.some((item: { id: number }) => item.id === api.id), true)
    assert.equal((await admin('POST', `/admin/apis/${api.id}/enable`)).status, 200)

    // Platform settings: defaults, validation, version check and the databases the data sources reach.
    const settings = (await admin('GET', '/admin/sql-settings')).json
    assert.deepEqual([settings.databaseLimit, settings.tenantLimit, settings.userLimit, settings.queueSeconds, settings.queueMax], [8, 3, 2, 10, 50])
    assert.deepEqual(settings.databases.map((d: { key: string; sources: { sqlApis: number }[] }) => [d.key, d.sources[0].sqlApis]), [['127.0.0.1:5432/x', 2]])
    const saved = await admin('PUT', '/admin/sql-settings', { ...settings, userLimit: 1, databases: [{ key: '127.0.0.1:5432/x', limit: 4 }, { key: 'gone:5432/y', limit: null }] })
    assert.equal(saved.status, 200)
    assert.deepEqual([saved.json.userLimit, saved.json.databases[0].limit], [1, 4])
    assert.equal((await admin('PUT', '/admin/sql-settings', settings)).status, 409)
    assert.equal((await admin('PUT', '/admin/sql-settings', { ...saved.json, queueSeconds: 121 })).status, 400)

    // A caller that goes away while its identity is verified is logged as gone (499), not as turned away by the queue.
    const controller = new AbortController()
    verifying = () => controller.abort()
    f.db.prepare('UPDATE sql_setting SET user_limit = 0').run() // no free slot: the call would have to queue
    const abandoned = await f.app.request('/open/sql', { method: 'POST', body: JSON.stringify({ sql: 'SELECT 1' }), signal: controller.signal,
      headers: { Authorization: 'synthetic-token', 'Content-Type': 'application/json' } })
    verifying = undefined
    f.db.prepare('UPDATE sql_setting SET user_limit = 1').run()
    assert.equal(abandoned.status, 499)
    const view = { tenantId: DEFAULT_TENANT, unrouted: true }
    assert.equal(f.logs.list(view, {}).items[0].status, 499)

    // Logs written by 2.1.0 kept the database's whole error report in the response preview; members see it reduced.
    const at = new Date().toISOString()
    const historical = (responseBody: string) => f.logs.write({ tenantId: DEFAULT_TENANT, requestId: `old-${responseBody.length}`, at, apiId: api.id, mode: 'SQL',
      elapsedMs: 5, rowCount: 0, ok: false, error: 'SQL 执行失败', requestTrace: { method: 'POST', path: '/open/sql', status: 400, responseType: 'application/json',
        headers: '{}', headersTruncated: false, query: '', queryTruncated: false, body: '{"sql":"SELECT * FROM t WHERE phone = \'13800138000\'"}', bodyTruncated: false,
        bodyNote: null, api: { ...api, mode: 'SQL' }, responseBody, responseBodyTruncated: false, responseBodyNote: null,
        sql: { text: "SELECT * FROM t WHERE phone = '13800138000'", maxRows: 200, staffNo: '0001', datasourceId: source.id, queuedMs: 0, executionMs: 3,
          columns: null, truncated: null, sqlstate: '22P02' } } })
    historical(JSON.stringify({ code: 40002, message: 'SQL 执行失败', request_id: 'r1', error: { sqlstate: '22P02',
      message: '无效的类型 integer 输入语法: "13800138000"', detail: 'Failing row contains (13800138000)', hint: null, position: 31 } }, null, 2))
    historical('{"code": 40002, "message": "SQL 执行失败", "error": {"sqlstate": "22P02", "message": "13800138000 …')
    const [cut, full] = f.logs.list(view, {}).items
    const memberView = async (id: number) => (await member('GET', `/admin/logs/${id}/details`)).json.request
    const reduced = await memberView(full.id)
    assert.doesNotMatch(JSON.stringify(reduced), /13800138000|Failing row/)
    assert.deepEqual(JSON.parse(reduced.responseBody), { code: 40002, message: 'SQL 执行失败', request_id: 'r1', error: { sqlstate: '22P02', position: 31 } })
    const hidden = await memberView(cut.id)
    assert.deepEqual([hidden.responseBody, hidden.responseBodyNote], [null, '自助 SQL 的请求内容只有租户管理员可以查看'])
    assert.doesNotMatch(JSON.stringify(hidden), /13800138000/)
    assert.match((await admin('GET', `/admin/logs/${full.id}/details`)).json.request.responseBody, /Failing row contains/)

    const docs = (await admin('GET', '/admin/api-docs')).json
    const operation = docs.paths['/open/sql'].post
    assert.deepEqual(operation.requestBody.content['application/json'].schema.required, ['sql'])
    assert.ok(operation.responses[504] && operation.responses[422])
  } finally {
    await f.close()
  }
})

test('SQL API calls run as the account, read only, with the database\'s own errors, limits and cancellation', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async t => {
  const f = fixture()
  const suffix = randomBytes(4).toString('hex')
  const schema = `sqltest_${suffix}`, role = `sqltest_${suffix}`, password = `pw-${suffix}`
  const root = new pg.Client({ connectionString: PG_URL })
  await root.connect()
  let staff = '0001'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ active: true, staff }))
  const activity = async (application: string) => (await root.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state = 'active'", [application])).rows[0].n as number
  try {
    // An account with write privileges, as the accounts that already exist have; no access to the secret table.
    await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}';
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.item (id int8, price numeric(12,2), at timestamptz, note text);
      INSERT INTO ${schema}.item VALUES (9007199254740993, 1.50, '2026-01-02 03:04:05.5+08', 'a'), (2, 2.00, NULL, 'b'), (3, 3.10, NULL, 'c');
      CREATE TABLE ${schema}.secret (id int);
      CREATE SEQUENCE ${schema}.seq;
      CREATE VIEW ${schema}.item_view AS SELECT id, note FROM ${schema}.item;
      CREATE FUNCTION ${schema}.writes() RETURNS int LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${schema}.item (id) VALUES (99); RETURN 1; END $$;
      GRANT USAGE ON SCHEMA ${schema} TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.item, ${schema}.item_view TO ${role};
      GRANT USAGE, SELECT, UPDATE ON SEQUENCE ${schema}.seq TO ${role};`)
    const url = new URL(PG_URL!)
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), username: role, password })
    f.seed(source.id)
    const connection = f.apis.connections.save(DEFAULT_TENANT, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH', config: verifier })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'sql', code: 'sql', path: '/open/sql', mode: 'SQL', auth: 'EXTERNAL', authConnectionId: connection.id,
      datasourceId: source.id, accessPolicy: policy, searchPath: schema, timeoutSeconds: 2, maxRows: 2, enabled: true })
    const call = async (body: unknown, signal?: AbortSignal) => {
      const response = await f.app.request('/open/sql', { method: 'POST', body: JSON.stringify(body), signal,
        headers: { Authorization: 'synthetic-token', 'Content-Type': 'application/json' } })
      return { status: response.status, headers: response.headers, json: await response.json() }
    }

    // Results: column types, repeated names, exact numbers and times, the search path, truncation.
    const ok = await call({ sql: 'SELECT i.id, i.price, i.at, n.id, n.note FROM item i JOIN item_view n USING (note) ORDER BY i.price' })
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    assert.deepEqual(ok.json.data.columns, [{ name: 'id', type: 'bigint' }, { name: 'price', type: 'numeric(12,2)' },
      { name: 'at', type: 'timestamp with time zone' }, { name: 'id', type: 'bigint' }, { name: 'note', type: 'text' }])
    const raw = await (await f.app.request('/open/sql', { method: 'POST', body: JSON.stringify({ sql: 'SELECT id, price FROM item ORDER BY price', maxRows: 1 }),
      headers: { Authorization: 'synthetic-token', 'Content-Type': 'application/json' } })).text()
    assert.match(raw, /"rows":\[\[9007199254740993,1\.50\]\]/)
    assert.match(raw, /"meta":\{"count":1,"truncated":true,"truncated_by":"rows","source":"SQL"/)
    assert.equal(ok.json.meta.count, 2)
    assert.equal(ok.json.meta.truncated, true) // api.maxRows = 2
    assert.equal((await call({ sql: 'SELECT 1', maxRows: 3 })).status, 400)
    assert.equal((await call({ sql: 'SELECT 1', extra: 1 })).status, 400)
    assert.deepEqual((await call({ sql: 'SHOW search_path' })).json.data.rows, [[schema]])
    assert.deepEqual((await call({ sql: 'SELECT current_setting(\'application_name\')' })).json.data.rows, [['databridge-sql/default/0001']])

    // Writes fail in the database whatever form they take; the account's privileges decide what can be read.
    for (const sql of [`WITH w AS (INSERT INTO item (id) VALUES (7) RETURNING id) SELECT * FROM w`, 'SELECT * INTO copy FROM item',
      'SELECT writes()', 'SELECT nextval(\'seq\')', 'SELECT * FROM item FOR UPDATE', "SELECT set_config('transaction_read_only', 'off', true), (SELECT 1)",
      'EXPLAIN ANALYZE DELETE FROM item']) {
      const refused = await call({ sql })
      assert.equal(refused.status, 400, sql)
      assert.equal(refused.json.code, 40002, sql)
      assert.match(refused.json.error.sqlstate, /^(25006|25001|0A000)$/, `${sql}: ${JSON.stringify(refused.json.error)}`)
    }
    assert.equal(Number((await root.query(`SELECT count(*) FROM ${schema}.item`)).rows[0].count), 3)
    const denied = await call({ sql: 'SELECT * FROM secret' })
    assert.deepEqual([denied.status, denied.json.error.sqlstate], [400, '42501'])
    const typo = await call({ sql: 'SELECT nmae FROM item' })
    assert.deepEqual([typo.json.error.sqlstate, typo.json.error.position], ['42703', 8])
    assert.ok(typo.json.error.hint) // the caller gets everything PostgreSQL said
    const view = { tenantId: DEFAULT_TENANT, unrouted: true }
    const typoLog = f.logs.detail(view, f.logs.list(view, {}).items[0].id).request!
    // The stored response keeps where and why, not the message or HINT, which can quote data; the message is kept for administrators.
    assert.deepEqual(JSON.parse(typoLog.responseBody!).error, { sqlstate: '42703', position: 8 })
    assert.doesNotMatch(typoLog.responseBody!, /nmae|hint/)
    assert.match(typoLog.sql!.message!, /nmae/)

    // Result size: a result stops before the row that would pass the limit; a single row over its limit fails the call.
    f.db.prepare('UPDATE sql_setting SET max_result_mb = 1, max_row_mb = 1').run()
    const sized = await call({ sql: "SELECT repeat('x', 600000) FROM generate_series(1, 2)" })
    assert.deepEqual([sized.status, sized.json.meta.count, sized.json.meta.truncated, sized.json.meta.truncated_by], [200, 1, true, 'bytes'])
    const huge = await call({ sql: "SELECT 1 AS n, repeat('x', 1100000) AS text" })
    assert.equal(huge.status, 422)
    assert.match(huge.json.message, /第 1 行.*超过单行上限 1 MB/)
    assert.equal((await call({ sql: 'SELECT id FROM item', maxRows: 1 })).json.meta.truncated_by, 'rows')
    f.db.prepare('UPDATE sql_setting SET max_result_mb = 10, max_row_mb = 2').run()
    assert.equal((await call({ sql: 'SELECT 1; DELETE FROM item' })).json.message, '每次只能执行一条语句')

    // Timeouts: the statement's own limit holds even if the statement tries to lift it; nothing is left running.
    const slow = await call({ sql: "SELECT set_config('statement_timeout', '0', false), pg_sleep(4)" })
    assert.equal(slow.status, 504)
    assert.equal(await activity('databridge-sql/default/0001'), 0)
    // Session state such as advisory locks ends with the call's own connection.
    assert.equal((await call({ sql: 'SELECT pg_advisory_lock(4242)' })).status, 200)
    assert.equal((await root.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242")).rows[0].n, 0)

    // A caller that goes away has its statement cancelled in the database.
    const controller = new AbortController()
    const abandoned = call({ sql: 'SELECT pg_sleep(1.8)' }, controller.signal).catch(() => null)
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(await activity('databridge-sql/default/0001'), 1)
    controller.abort()
    await abandoned
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await activity('databridge-sql/default/0001'), 0)
    // ...and is logged as gone, not as a timeout.
    assert.equal(f.logs.list(view, {}).items[0].status, 499)

    // Concurrency: one call per person, no waiting: the second call is turned away with Retry-After.
    f.db.prepare('UPDATE sql_setting SET user_limit = 1, queue_seconds = 0').run()
    const [first, second] = await Promise.all([call({ sql: 'SELECT pg_sleep(0.5)' }), call({ sql: 'SELECT pg_sleep(0.5)' })])
    assert.deepEqual([first.status, second.status].sort(), [200, 503])
    assert.equal((first.status === 503 ? first : second).headers.get('Retry-After'), '5')
    const turnedAway = f.logs.list(view, { ok: 'false' }).items.find(item => item.status === 503)!
    assert.equal(typeof f.logs.detail(view, turnedAway.id).request!.sql!.queuedMs, 'number') // the wait is recorded without a slot too
    // With a wait, the second call runs after the first.
    f.db.prepare('UPDATE sql_setting SET queue_seconds = 5').run()
    const queued = await Promise.all([call({ sql: 'SELECT pg_sleep(0.3)' }), call({ sql: 'SELECT pg_sleep(0.3)' })])
    assert.deepEqual(queued.map(result => result.status), [200, 200])
    assert.ok(Math.max(...queued.map(result => result.json.meta.queued_ms)) >= 200)
    // Another person is not held up by the first person's limit.
    staff = '0002'
    assert.equal((await call({ sql: 'SELECT 1' })).status, 200)
    staff = '0003'
    assert.equal((await call({ sql: 'SELECT 1' })).status, 403)

    // The call log keeps the whole statement and how it ran, never the rows.
    staff = '0002'
    const long = `SELECT note FROM item WHERE note <> '${'x'.repeat(9000)}' AND note <> 'c' ORDER BY note`
    assert.equal((await call({ sql: long })).status, 200)
    const entry = f.logs.list(view, {}).items.find(item => item.ok && item.rowCount === 2 && item.mode === 'SQL')!
    const detail = f.logs.detail(view, entry.id).request!
    assert.equal(detail.sql!.text, long)
    assert.deepEqual([detail.sql!.staffNo, detail.sql!.columns, detail.sql!.truncated, detail.sql!.maxRows], ['0002', ['note'], false, 2])
    assert.equal(detail.responseBody, null)
    assert.doesNotMatch(JSON.stringify(detail), /"a"|"b"/)
    const failures = f.logs.list(view, { ok: 'false' }).items.filter(item => item.status === 400)
    assert.ok(failures.some(item => f.logs.detail(view, item.id).request!.sql!.sqlstate === '42703'))

    // The editor's test runs the statement through the same path.
    staff = '0001'
    await f.auth.bootstrap()
    const admin = await f.session('admin', 'synthetic-admin-password')
    const tested = await admin('POST', '/admin/apis/test', { api: { ...(await admin('GET', `/admin/apis/${api.id}`)).json }, params: { sql: 'SELECT 1 AS one, 2 AS one' } },
      { 'X-DataBridge-Test-Credential': 'synthetic-token' })
    assert.equal(tested.status, 200, JSON.stringify(tested.json))
    assert.deepEqual([tested.json.columns.map((c: { name: string }) => c.name), tested.json.rows, tested.json.rowsJson], [['one', 'one'], [[1, 2]], '[[1,2]]'])
    // rowsJson is the result as the API returns it, numbers with all their digits (the admin JSON sends them as strings).
    const exact = await admin('POST', '/admin/apis/test', { api: (await admin('GET', `/admin/apis/${api.id}`)).json,
      params: { sql: "SELECT 9007199254740993::int8 AS big, 1.50::numeric AS amount, NULL AS n, '' AS e, 0 AS z" } }, { 'X-DataBridge-Test-Credential': 'synthetic-token' })
    assert.equal(exact.json.rowsJson, '[[9007199254740993,1.50,null,"",0]]')
    const realtime = await admin('POST', '/admin/apis/test', { api: { name: 'r', code: 'r', path: '/open/r', mode: 'REALTIME', auth: 'API_KEY', datasourceId: source.id,
      sql: "SELECT 9007199254740993::int8 AS big, 1.50::numeric AS amount, :q AS q", params: [{ name: 'q', type: 'string', required: true }] }, params: { q: 'x' } })
    assert.deepEqual([realtime.status, realtime.json.rowsJson], [200, '[{"big":9007199254740993,"amount":1.50,"q":"x"}]'])
    const testFailure = await admin('POST', '/admin/apis/test', { api: (await admin('GET', `/admin/apis/${api.id}`)).json, params: { sql: 'SELECT nope' } },
      { 'X-DataBridge-Test-Credential': 'synthetic-token' })
    assert.deepEqual([testFailure.status, testFailure.json.error.sqlstate], [400, '42703'])

    // Tests in the editor run statements too: each is kept in the call log like a call, with the administrator who
    // ran it, under the audit retention of SQL calls, and the log tells tests from calls.
    const saved = (await admin('GET', `/admin/apis/${api.id}`)).json
    const credential = { 'X-DataBridge-Test-Credential': 'synthetic-token' }
    const timedOut = await admin('POST', '/admin/apis/test', { api: { ...saved, timeoutSeconds: 1 }, params: { sql: 'SELECT pg_sleep(3)' } }, credential)
    assert.equal(timedOut.status, 504)
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 400)
    await admin('POST', '/admin/apis/test', { api: saved, params: { sql: 'SELECT pg_sleep(2) AS cancelled' } }, credential, stop.signal).catch(() => {})
    staff = '0003' // not allowed: the statement is kept though it did not run
    assert.equal((await admin('POST', '/admin/apis/test', { api: saved, params: { sql: 'SELECT 42 AS denied' } }, credential)).status, 403)
    staff = '0001'
    const tests = async () => {
      for (let i = 0; i < 100; i++) {
        const items = (await admin('GET', '/admin/logs?origin=TEST&limit=100')).json.items as { id: number; status: number; ok: boolean; testBy: string | null;
          mode: string; rowCount: number; apiId: number | null; apiName: string }[]
        if (items.some(item => item.status === 499)) return items
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      throw new Error('the cancelled test was not logged')
    }
    const logged = await tests()
    assert.ok(logged.every(item => item.testBy === 'admin' && item.mode === 'SQL' && item.apiId === api.id && item.apiName === 'sql'))
    const text = async (id: number) => (await admin('GET', `/admin/logs/${id}/details`)).json.request
    const byStatus = new Map(await Promise.all(logged.map(async item => [item.status, { item, detail: await text(item.id) }] as const)))
    assert.deepEqual([...byStatus.keys()].sort(), [200, 400, 403, 499, 504])
    assert.deepEqual([byStatus.get(400)!.detail.sql.text, byStatus.get(400)!.detail.sql.sqlstate, byStatus.get(400)!.detail.sql.staffNo,
      byStatus.get(400)!.detail.sql.datasourceId], ['SELECT nope', '42703', '0001', source.id])
    assert.equal(byStatus.get(504)!.detail.sql.text, 'SELECT pg_sleep(3)')
    // The error in the list is the one calls log, without the database's detail the administrator was shown.
    assert.ok(logged.every(item => !/：/.test((item as { error?: string | null }).error ?? '')))
    assert.deepEqual([byStatus.get(499)!.detail.sql.text, byStatus.get(499)!.item.ok], ['SELECT pg_sleep(2) AS cancelled', false])
    assert.deepEqual([byStatus.get(403)!.detail.sql.text, byStatus.get(403)!.detail.errorStage, byStatus.get(403)!.detail.authorization.staffNo],
      ['SELECT 42 AS denied', 'authorization', '0003'])
    const passed = byStatus.get(200)!
    assert.ok(passed.item.rowCount >= 1 && passed.detail.responseBody === null && Array.isArray(passed.detail.sql.columns))
    assert.doesNotMatch(JSON.stringify([...byStatus.values()].map(entry => entry.detail)), /synthetic-token|9007199254740993/)
    const calls = (await admin('GET', '/admin/logs?origin=CALL&limit=500')).json.items as { testBy: string | null }[]
    assert.ok(calls.length > 0 && calls.every(item => item.testBy === null))
    // Tests are not calls: they count neither in the overview's failures nor in monitoring.
    const stats = (await admin('GET', '/admin/logs/stats')).json
    assert.equal(stats.total, calls.length)

    // Tenant members see how SQL calls ran, but not the statements or the database's messages; administrators see both.
    assert.equal((await admin('POST', '/admin/users', { username: 'member', password: 'member-password-1' })).status, 201)
    assert.equal((await admin('POST', '/admin/members', { username: 'member', role: 'MEMBER' })).status, 201)
    const member = await f.session('member', 'member-password-1')
    const typoEntry = f.logs.list(view, { ok: 'false', origin: 'CALL' }).items.find(item => f.logs.detail(view, item.id).request!.sql?.sqlstate === '42703')!
    const seenByMember = (await member('GET', `/admin/logs/${typoEntry.id}/details`)).json.request
    assert.deepEqual([seenByMember.body, seenByMember.sql.text, seenByMember.sql.message, seenByMember.sql.hidden, seenByMember.sql.sqlstate], [null, null, null, true, '42703'])
    assert.doesNotMatch(JSON.stringify(seenByMember), /nmae/)
    const seenByAdmin = (await admin('GET', `/admin/logs/${typoEntry.id}/details`)).json.request
    assert.equal(seenByAdmin.sql.text, 'SELECT nmae FROM item')
  } finally {
    await f.close()
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP ROLE IF EXISTS ${role}`).catch(() => {})
    await root.end()
  }
})

test('the call log keeps a statement whole, unless it was refused for its length', () => {
  const longest = `SELECT '${'x'.repeat(100_000 - 9)}'`
  assert.equal(longest.length, 100_000)
  assert.equal(loggedSql(longest), longest)
  assert.throws(() => checkQuery(longest + ' '), /过长/)
  const kept = loggedSql('SELECT 1 -- ' + 'x'.repeat(5_000_000))
  assert.ok(kept.startsWith('SELECT 1 -- x') && kept.length < 8200)
  assert.match(kept, /原文 5000012 个字符/)
})
