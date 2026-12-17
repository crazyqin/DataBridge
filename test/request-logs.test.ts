import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LogMaintenance, LogSettings } from '../server/retention.ts'
import { storedDetails } from './details.ts'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { validateExternalAuth } from '../server/external-auth.ts'
import { Logs } from '../server/logs.ts'
import { callDiagnostics } from '../server/request-diagnostics.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-request-log-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-log-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db), app = createApp({ config, db, auth, sources, apis, logs })
  return { config, db, auth, sources, apis, logs, app, async close() {
    apis.stopSchedules(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}
const definition = { name: 'Request logs', code: 'request_logs', path: '/open/request-logs', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
  fields: [{ name: 'q', type: 'string' }, { name: 'id', type: 'integer' }, { name: 'amount', type: 'decimal' }], filters: ['q', 'id', 'amount'] }

test('24-hour stats count every recorded outcome across pagination and preserve exact time boundaries', async t => {
  const end = Date.parse('2026-10-22T04:00:00.123Z'), start = end - 86_400_000
  t.mock.timers.enable({ apis: ['Date'], now: end })
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    let sequence = 0
    const write = (at: number, ok: boolean, apiId: number | null = null, streaming = false) => {
      const trace = streaming ? callDiagnostics(new Request('http://localhost/open/stream')).trace : undefined
      if (trace) { trace.status = 200; trace.responseType = 'text/event-stream' }
      f.logs.write({ tenantId: DEFAULT_TENANT, requestId: `stats-${++sequence}`, at: new Date(at).toISOString(), apiId, mode: null,
        elapsedMs: 1, rowCount: 0, ok, error: ok ? null : 'synthetic failure', requestTrace: trace })
    }
    write(start - 1, false)
    write(end + 1, false)
    write(start, false)
    write(end, false)
    write(start + 1, false, null, true) // SSE may fail after sending HTTP 200.
    write(start + 1, true, api.id)
    await f.apis.remove(DEFAULT_TENANT, api.id)
    for (let i = 0; i < 600; i++) write(end - 1, true)
    assert.ok(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, { limit: '8' }).items.every(item => item.ok))
    // Out-of-range paging is refused rather than quietly changed.
    assert.throws(() => f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, { limit: '1000' }), /limit 必须是 1 到 500/)
    const stats = f.logs.stats({ tenantId: DEFAULT_TENANT, unrouted: true })
    assert.deepEqual(stats, { from: new Date(start).toISOString(), to: new Date(end).toISOString(), total: 604, failed: 3 })
    const failures = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, { from: stats.from, to: stats.to, ok: 'false' })
    assert.equal(failures.items.length, stats.failed)
    assert.ok(failures.items.every(item => !item.ok))
  } finally { await f.close() }
})

test('stats require an administrator and report empty, successful and rejected calls correctly', async () => {
  const f = fixture()
  try {
    assert.equal((await f.app.request('/admin/logs/stats')).status, 401)
    await f.auth.bootstrap()
    const token = await f.auth.login('admin', 'synthetic-log-password', 'test')
    const headers = { Cookie: `databridge_session=${token}` }
    const read = async () => {
      const response = await f.app.request('/admin/logs/stats', { headers })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      return await response.json()
    }
    let stats = await read()
    assert.equal(stats.total, 0)
    assert.equal(stats.failed, 0)
    assert.equal(Date.parse(stats.to) - Date.parse(stats.from), 86_400_000)
    f.apis.save(DEFAULT_TENANT, undefined, definition)
    assert.equal((await f.app.request('/open/request-logs')).status, 200)
    assert.equal((await f.app.request('/open/missing')).status, 404)
    stats = await read()
    assert.equal(stats.total, 2)
    assert.equal(stats.failed, 1)
  } finally { await f.close() }
})

test('call previews retain original values, exact numbers and repeated query parameters', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    api.externalAuth = validateExternalAuth({ url: 'https://identity.example.invalid', inputHeader: 'X-Custom-Ticket', inputPrefix: 'Bearer ',
      tokenLocation: 'query', tokenName: 'ticket', headers: { 'X-Service-Key': 'synthetic-service-secret' } })
    const diagnostic = callDiagnostics(new Request('https://bridge.example.invalid/open/request-logs?q=one&q=two&ticket=hidden-ticket&alias=synthetic-bare-key', {
      method: 'POST', headers: { 'X-Custom-Ticket': 'Bearer synthetic-user-ticket', Authorization: 'Bearer synthetic-bare-key',
        'X-API-Key': 'synthetic-api-key', Cookie: 'session=synthetic-cookie', 'User-Agent': 'SyntheticClient/1' },
    }), api)
    diagnostic.captureBody('{"id":9007199254740993,"amount":1.10,"nested":{"password":"hidden-password","api_key":"hidden-key"},"alias":"synthetic-user-ticket","cookieAlias":"synthetic-cookie","keyAlias":"synthetic-api-key","serviceAlias":"synthetic-service-secret"}')
    const trace = diagnostic.trace
    assert.deepEqual(JSON.parse(trace.query).q, ['one', 'two'])
    assert.match(trace.url!, /^https:\/\/bridge\.example\.invalid\/open\/request-logs\?/)
    assert.deepEqual(new URL(trace.url!).searchParams.getAll('q'), ['one', 'two'])
    assert.equal(new URL(trace.url!).searchParams.get('ticket'), 'hidden-ticket')
    assert.match(trace.body!, /9007199254740993/)
    assert.match(trace.body!, /1\.10/)
    assert.equal(JSON.parse(trace.headers)['user-agent'], 'SyntheticClient/1')
    // Credential headers are masked so stored logs cannot replay them; long values keep a short prefix.
    assert.equal(JSON.parse(trace.headers)['x-custom-ticket'], 'Bearer syn...[REDACTED]')
    assert.equal(JSON.parse(trace.headers).authorization, 'Bearer syn...[REDACTED]')
    assert.equal(JSON.parse(trace.headers).cookie, 'session=sy...[REDACTED]')
    assert.equal(JSON.parse(trace.headers)['x-api-key'], '[REDACTED]')
    assert.doesNotMatch(trace.headers, /synthetic-user-ticket|synthetic-bare-key|synthetic-cookie|synthetic-api-key/)
    assert.equal(JSON.parse(trace.body!).nested.password, 'hidden-password')
    assert.equal(JSON.parse(trace.body!).serviceAlias, 'synthetic-service-secret')
    assert.doesNotMatch(trace.body! + trace.query + trace.url, /\[REDACTED\]/)
    const numeric = callDiagnostics(new Request('https://bridge.example.invalid/open/request-logs', {
      method: 'POST', headers: { 'X-Custom-Ticket': '9007199254740993' },
    }), api)
    numeric.captureBody('{"alias":9007199254740993,"ordinaryNumber":7}')
    assert.match(numeric.trace.body!, /"alias": 9007199254740993/)
    assert.equal(JSON.parse(numeric.trace.body!).ordinaryNumber, 7)
    assert.doesNotMatch(numeric.trace.body!, /\[REDACTED\]/)
  } finally { await f.close() }
})

test('previews remain bounded in UTF-8 and malformed JSON retains its original text', () => {
  const diagnostic = callDiagnostics(new Request('https://bridge.example.invalid/open/test?q=' + '长'.repeat(5000), {
    method: 'POST', headers: { 'User-Agent': '长'.repeat(5000).replaceAll('长', 'abc') },
  }))
  diagnostic.captureBody(JSON.stringify({ q: '长'.repeat(5000), password: 'hidden-password' }))
  for (const key of ['query', 'headers', 'body'] as const) {
    assert.ok(Buffer.byteLength(diagnostic.trace[key]!) <= 8192)
    assert.ok(!diagnostic.trace[key]!.endsWith('\uFFFD'))
  }
  assert.equal(diagnostic.trace.queryTruncated, true)
  assert.equal(diagnostic.trace.headersTruncated, true)
  assert.equal(diagnostic.trace.bodyTruncated, true)
  const malformed = callDiagnostics(new Request('https://bridge.example.invalid/open/test', { method: 'POST' }))
  malformed.captureBody('{"password": "hidden-malformed-secret')
  assert.equal(malformed.trace.body, '{"password": "hidden-malformed-secret')
  assert.match(malformed.trace.bodyNote!, /不是有效的 JSON/)
  malformed.captureBody('{"q":"' + '长'.repeat(5000))
  assert.equal(malformed.trace.bodyTruncated, true)
  assert.ok(Buffer.byteLength(malformed.trace.body!) <= 8192)
  assert.ok(!malformed.trace.body!.endsWith('\uFFFD'))
})

test('a large body sent before any check does not hold up the server', async () => {
  // Parsing 2 MiB of numbers with exact-number handling took about 1.5 seconds on the main thread.
  const numbers = '[' + Array(1024 * 1024 - 1).fill('1').join(',') + ']'
  const diagnostic = callDiagnostics(new Request('https://bridge.example.invalid/open/test', { method: 'POST' }))
  let started = performance.now()
  diagnostic.captureBody(numbers)
  assert.ok(performance.now() - started < 300)
  assert.equal(diagnostic.trace.body, numbers.slice(0, 8192))
  assert.equal(diagnostic.trace.bodyTruncated, true)
  assert.match(diagnostic.trace.bodyNote!, /超过 16 KiB/)

  // The limit counts UTF-8 bytes: 5000 Chinese characters are 15000 bytes but only 5000 UTF-16 code units.
  const chinese = (padding: number) => `{"q":"${'长'.repeat(5000)}${'a'.repeat(padding)}"}`
  const atLimit = chinese(16 * 1024 - 8 - 15000)
  assert.equal(Buffer.byteLength(atLimit, 'utf8'), 16 * 1024)
  const formatted = callDiagnostics(new Request('https://bridge.example.invalid/open/test', { method: 'POST' }))
  formatted.captureBody(atLimit)
  assert.match(formatted.trace.body!, /^\{\n {2}"q": "长/)
  assert.equal(formatted.trace.bodyNote, null)
  const overLimit = chinese(16 * 1024 - 8 - 15000 + 1)
  assert.ok(overLimit.length < 16 * 1024)
  const raw = callDiagnostics(new Request('https://bridge.example.invalid/open/test', { method: 'POST' }))
  raw.captureBody(overLimit)
  assert.match(raw.trace.body!, /^\{"q":"长/)
  assert.ok(Buffer.byteLength(raw.trace.body!) <= 8192)
  assert.equal(raw.trace.bodyTruncated, true)
  assert.match(raw.trace.bodyNote!, /超过 16 KiB/)

  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, { ...definition, method: 'POST', auth: 'API_KEY' })
    started = performance.now()
    const rejected = await f.app.request('/open/request-logs', { method: 'POST', headers: { 'X-API-Key': 'invalid-synthetic-key' }, body: numbers })
    assert.equal(rejected.status, 401)
    assert.ok(performance.now() - started < 500)
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].apiId, api.id)

    started = performance.now()
    const login = await f.app.request('/auth/login', { method: 'POST', headers: { 'X-Requested-With': 'DataBridge' }, body: numbers })
    assert.equal(login.status, 413)
    assert.equal((await login.json()).code, 41301)
    assert.ok(performance.now() - started < 300)
    await f.auth.bootstrap()
    const signedIn = await f.app.request('/auth/login', { method: 'POST', headers: { 'X-Requested-With': 'DataBridge' },
      body: JSON.stringify({ username: 'admin', password: 'synthetic-log-password' }) })
    assert.equal(signedIn.status, 200)
  } finally { await f.close() }
})

test('GET, POST, rejected authorization and invalid parameters retain request details with actual status', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    f.apis.createRow(DEFAULT_TENANT, api.id, { q: 'query-one', id: 1, amount: '1.10' })
    const last = () => f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id).request!
    let response = await f.app.request('/open/request-logs?q=query-one&page=1&pageSize=2')
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(last().query), { q: 'query-one', page: '1', pageSize: '2' })
    assert.equal(last().status, 200)
    assert.equal(last().body, null)
    assert.equal(last().url, 'http://localhost/open/request-logs?q=query-one&page=1&pageSize=2')
    assert.equal(last().api!.name, definition.name)
    assert.equal(last().api!.code, definition.code)
    assert.equal(last().api!.version, api.version)
    assert.deepEqual(last().pagination, { page: 1, pageSize: 2 })
    assert.deepEqual(JSON.parse(last().parameters!), { q: 'query-one' })
    const wire = await response.text()
    assert.deepEqual(JSON.parse(last().responseBody!), JSON.parse(wire))
    assert.equal(last().responseBytes, Buffer.byteLength(wire))
    assert.equal(last().statusText, 'OK')
    assert.deepEqual(JSON.parse(last().responseHeaders!), Object.fromEntries(response.headers))
    assert.equal(JSON.parse(last().responseHeaders!)['x-request-id'], f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].requestId)
    assert.ok(last().steps!.every(step => step.ok && step.elapsedMs >= 0))
    assert.equal(last().errorStage, null)
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].rowCount, 1)
    f.apis.save(DEFAULT_TENANT, api.id, { ...definition, method: 'POST', version: api.version })
    response = await f.app.request('/open/request-logs?context=example', { method: 'POST', body: '{"id":9007199254740993,"amount":1.10}' })
    assert.equal(response.status, 200)
    assert.match(last().body!, /9007199254740993/)
    assert.match(last().body!, /1\.10/)
    assert.equal(JSON.parse(last().query).context, 'example')
    assert.equal((await f.app.request('/open/request-logs', { method: 'POST', body: '{"unknown":"example"}' })).status, 400)
    assert.equal(last().status, 400)
    assert.equal(JSON.parse(last().body!).unknown, 'example')
    assert.equal((await f.app.request('/open/request-logs', { method: 'POST', body: '{"password":"never-persist' })).status, 400)
    assert.equal(last().body, '{"password":"never-persist')
    assert.match(last().bodyNote!, /不是有效的 JSON/)
    f.apis.save(DEFAULT_TENANT, api.id, { ...definition, method: 'POST', auth: 'API_KEY', version: f.apis.get(DEFAULT_TENANT, api.id).version })
    response = await f.app.request('/open/request-logs', { method: 'POST', headers: { 'X-API-Key': 'invalid-synthetic-key' }, body: '{"q":"query-one","alias":"invalid-synthetic-key"}' })
    assert.equal(response.status, 401)
    assert.equal(last().status, 401)
    assert.equal(last().errorStage, 'access')
    assert.equal(last().steps!.at(-1)!.ok, false)
    assert.deepEqual(JSON.parse(last().responseBody!), await response.json())
    assert.deepEqual(JSON.parse(last().responseHeaders!), Object.fromEntries(response.headers))
    assert.equal(JSON.parse(last().body!).q, 'query-one')
    assert.equal(JSON.parse(last().headers)['x-api-key'], '[REDACTED]')
    assert.equal(JSON.parse(last().body!).alias, 'invalid-synthetic-key')
    response = await f.app.request('/open/missing?q=missing-input')
    assert.equal(response.status, 404)
    assert.equal(last().status, 404)
    assert.equal(last().path, '/open/missing')
    assert.equal(last().errorStage, 'routing')
    assert.equal(last().api, null)
    assert.equal(last().headers, '')
    assert.match(last().bodyNote!, /未匹配/)
    assert.equal(JSON.parse(last().responseBody!).code, 40401)
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].apiId, null)
    const stored = JSON.stringify(storedDetails(f.db, 'request_detail_log'))
    // Body values stay as sent; only the X-API-Key header itself is masked.
    assert.match(stored, /"alias.*invalid-synthetic-key/)
    assert.doesNotMatch(stored, /x-api-key[^,]*invalid-synthetic-key/)
    assert.match(stored, /never-persist/)
    assert.doesNotMatch(JSON.stringify(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {})), /query-one|missing-input|9007199254740993/)
  } finally { await f.close() }
})

test('call details require admin access, remain readable after API deletion and follow log retention', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    await f.app.request('/open/request-logs?q=admin-only-query')
    const log = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0]
    const path = `/admin/logs/${log.id}/details`
    assert.equal((await f.app.request(path)).status, 401)
    await f.auth.bootstrap()
    const token = await f.auth.login('admin', 'synthetic-log-password', 'test')
    const headers = { Cookie: `databridge_session=${token}` }
    await f.apis.remove(DEFAULT_TENANT, api.id)
    const response = await f.app.request(path, { headers })
    assert.equal(response.status, 200)
    const detail = (await response.json()).request
    assert.equal(JSON.parse(detail.query).q, 'admin-only-query')
    assert.equal(detail.api.name, definition.name)
    assert.equal(detail.api.code, definition.code)
    assert.equal(detail.api.id, api.id)
    assert.equal(detail.url, 'http://localhost/open/request-logs?q=admin-only-query')
    assert.equal((await f.app.request('/admin/logs/9999/details', { headers })).status, 404)
    f.db.prepare('UPDATE request_log SET at = ?').run('2000-01-01T00:00:00.000Z')
    await new LogMaintenance(f.db, (s => (s.ensure({ logRetentionDays: 30, auditRetentionDays: 365 } as never), s))(new LogSettings(f.db))).cleanup('MANUAL')
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM request_detail_log').get()!.n, 0)
    assert.equal((await f.app.request(path, { headers })).status, 404)
  } finally { await f.close() }
})


test('response previews preserve exact numbers and cross-field copies and bound every stored preview', () => {
  const diagnostic = callDiagnostics(new Request('https://bridge.example.invalid/open/test?alias=request-secret', {
    method: 'POST', headers: { 'X-Alias': 'request-secret' },
  }))
  diagnostic.captureBody('{"password":"request-secret","alias":"response-secret","id":9007199254740993}')
  diagnostic.captureResponseBody('{"id":9007199254740993,"amount":1.10,"token":"response-secret","alias":"response-secret","nested":{"password":"nested-secret"},"requestAlias":"request-secret","text":"' + '长'.repeat(5000) + '"}')
  diagnostic.captureResponse(new Response(null, { status: 200, headers: {
    'Content-Type': 'application/json', 'Set-Cookie': 'session=response-cookie; HttpOnly', 'X-Echo': 'request-secret',
  } }))
  assert.match(diagnostic.trace.responseBody!, /9007199254740993/)
  assert.match(diagnostic.trace.responseBody!, /1\.10/)
  assert.match(diagnostic.trace.responseBody!, /response-secret/)
  assert.match(diagnostic.trace.responseBody!, /nested-secret/)
  assert.equal(JSON.parse(diagnostic.trace.body!).password, 'request-secret')
  assert.equal(JSON.parse(diagnostic.trace.headers)['x-alias'], 'request-secret')
  assert.equal(new URL(diagnostic.trace.url!).searchParams.get('alias'), 'request-secret')
  assert.doesNotMatch(JSON.stringify(diagnostic.trace), /\[REDACTED\]/)
  assert.equal(diagnostic.trace.responseBodyTruncated, true)
  assert.equal(JSON.parse(diagnostic.trace.responseHeaders!)['set-cookie'], 'session=response-cookie; HttpOnly')
  for (const key of ['url','query','headers','body','responseHeaders','responseBody'] as const) {
    assert.ok(Buffer.byteLength(diagnostic.trace[key]!) <= 8192)
    assert.ok(!diagnostic.trace[key]!.endsWith('\uFFFD'))
  }
})

test('client address respects proxy trust and stored API snapshots do not follow later edits', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    const request = () => f.app.request('https://bridge.example.invalid/open/request-logs?q=example', {
      headers: { 'X-Forwarded-For': '203.0.113.42, 10.0.0.8', 'User-Agent': 'SyntheticCaller/2' },
    })
    await request()
    const first = f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0]
    assert.equal(f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, first.id).request!.clientAddress, 'unknown')
    f.config.trustProxy = 1
    await request()
    assert.equal(f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id).request!.clientAddress, '10.0.0.8')
    f.config.trustProxy = 2
    await request()
    assert.equal(f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id).request!.clientAddress, '203.0.113.42')
    f.apis.save(DEFAULT_TENANT, api.id, { ...definition, name: 'Renamed interface', code: 'renamed_interface', version: api.version })
    assert.equal(f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, first.id).request!.api!.name, definition.name)
    assert.equal(f.logs.detail({ tenantId: DEFAULT_TENANT, unrouted: true }, first.id).request!.api!.code, definition.code)
  } finally { await f.close() }
})

test('a page of the log holds the newest matching calls, with their names, whatever is filtered or scoped', async () => {
  const { db, logs, close } = fixture()
  try {
    db.exec("INSERT INTO tenant (id, code, name, created_at, updated_at) VALUES (2, 'other', '其他', 'now', 'now')")
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
    // 300 calls: every third failed, every fifth another tenant's, every seventh matched no API.
    for (let n = 1; n <= 300; n++) {
      const tenantId = n % 7 === 0 ? null : n % 5 === 0 ? 2 : DEFAULT_TENANT
      logs.write({ tenantId, requestId: `r${n}`, at: at(n), apiId: n % 7 === 0 ? null : 1, mode: 'MANUAL', elapsedMs: 1, rowCount: 0,
        ok: n % 3 !== 0, error: null, requestTrace: { method: 'GET', path: '/open/x', api: { name: `接口 ${n}` } } as never })
    }
    const expected = (keep: (n: number) => boolean, view = { tenantId: DEFAULT_TENANT, unrouted: false }) =>
      Array.from({ length: 300 }, (_, i) => 300 - i).filter(n => keep(n) && (n % 7 === 0 ? view.unrouted : (n % 5 === 0 ? 2 : DEFAULT_TENANT) === view.tenantId))
    const own = { tenantId: DEFAULT_TENANT, unrouted: false }
    const names = (items: { requestId: string; apiName: string | null }[]) => items.map(item => Number(item.requestId.slice(1)))
    const first = logs.list(own, { limit: '8' })
    assert.deepEqual(names(first.items), expected(() => true).slice(0, 8))
    assert.equal(first.items[0].apiName, `接口 ${expected(() => true)[0]}`)
    // Following pages continue where the last one ended, without gaps or repeats.
    const all: number[] = []
    for (let before: number | null | undefined; ;) {
      const page = logs.list(own, { limit: '50', ...(before ? { before: String(before) } : {}) })
      all.push(...names(page.items))
      if (!page.nextBefore) break
      before = page.nextBefore
    }
    assert.deepEqual(all, expected(() => true))
    assert.deepEqual(names(logs.list(own, { ok: 'false', limit: '10' }).items), expected(n => n % 3 === 0).slice(0, 10))
    assert.deepEqual(names(logs.list(own, { from: at(100), to: at(110) }).items), expected(n => n >= 100 && n <= 110))
    const platform = { tenantId: DEFAULT_TENANT, unrouted: true }
    assert.deepEqual(names(logs.list(platform, { limit: '20' }).items), expected(() => true, platform).slice(0, 20))
  } finally {
    await close()
  }
})
