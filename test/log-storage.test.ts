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
import { deflateRawSync } from 'node:zlib'
import { decodeDetail, DetailError, detailLength, encodeDetail, MAX_DETAIL_BYTES, MIN_COMPRESSED_BYTES } from '../server/log-codec.ts'
import { Logs, type LogEntry } from '../server/logs.ts'
import { LogMaintenance, LogSettings } from '../server/retention.ts'
import { Sources } from '../server/sources.ts'
import { undoV25 } from './legacy.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

const DAY = 86_400_000

function fixture(env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-log-storage-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-storage-password', WEB_DIR: join(dir, 'none'), ...env })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db)
  const settings = new LogSettings(db)
  settings.ensure(config)
  const maintenance = new LogMaintenance(db, settings)
  const app = createApp({ config, db, auth, sources, apis, logs, logSettings: settings, maintenance })
  let token: Promise<string> | undefined
  const call = async (path: string, init: RequestInit = {}) => {
    token ??= auth.bootstrap().then(() => auth.login('admin', 'synthetic-storage-password', 'test'))
    const response = await app.request(path, { ...init, headers: { Cookie: `databridge_session=${await token}`, 'X-Requested-With': 'DataBridge',
      'Content-Type': 'application/json', ...init.headers } })
    return { status: response.status, body: response.status === 204 ? null : await response.json() }
  }
  return { config, db, auth, apis, logs, settings, maintenance, app, call, async close() {
    apis.stopSchedules(); await maintenance.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}

/** A call with request details of about 6 KB (like production's) and, if auth, identity verification details. */
function entry(at: number, ok: boolean, options: { auth?: boolean; name?: string } = {}): LogEntry {
  const body = JSON.stringify({ rows: Array.from({ length: 60 }, (_, i) => ({ id: i, amount: '12345678901234567890.123456789', note: `row ${i} 张三` })) })
  return {
    requestId: `r-${at}-${Math.random()}`, tenantId: DEFAULT_TENANT, at: new Date(at).toISOString(), apiId: 1, mode: 'REALTIME',
    elapsedMs: 5, rowCount: 60, ok, error: ok ? null : '数据源查询超时',
    requestTrace: { method: 'GET', path: '/open/x', status: ok ? 200 : 504, responseType: 'application/json', headers: '{}', headersTruncated: false,
      query: '{}', queryTruncated: false, body: null, bodyTruncated: false, bodyNote: null, responseBody: body,
      api: { name: options.name ?? '星辰查询' } as never },
    ...(options.auth ? { externalAuthTrace: { at: new Date(at).toISOString(), elapsedMs: 20, ok: true, error: null, detail: null, redacted: true,
      request: { method: 'POST', url: 'https://uap.example/verify', headers: { authorization: '[REDACTED]' }, body: 'x'.repeat(2000), truncated: false },
      response: { status: 200, statusText: 'OK', headers: {}, body: JSON.stringify({ active: true, staff: 'S000001', pad: 'y'.repeat(1500) }), truncated: false },
      checks: [] } as never } : {}),
  }
}

test('details are stored compressed when that pays, and read back exactly', () => {
  const big = JSON.stringify({ n: JSON.rawJSON('12345678901234567890123'), d: JSON.rawJSON('0.10000000000000000001'), text: '数桥'.repeat(1000) })
  const stored = encodeDetail(big)
  assert.ok(stored instanceof Uint8Array)
  assert.ok(stored.byteLength < Buffer.byteLength(big) / 5)
  assert.equal(decodeDetail(stored), big)
  assert.equal(detailLength(stored), Buffer.byteLength(big))
  // Small details and details that do not compress stay text.
  assert.equal(encodeDetail('{"a":1}'), '{"a":1}')
  const random = JSON.stringify({ r: Buffer.from(Array.from({ length: 3000 }, () => Math.floor(Math.random() * 256))).toString('base64') })
  assert.ok(Buffer.byteLength(random) > MIN_COMPRESSED_BYTES)
  assert.ok(typeof encodeDetail(random) === 'string' || (encodeDetail(random) as Uint8Array).byteLength < Buffer.byteLength(random) * 0.9)
  // A damaged detail fails on its own, with a reason.
  const damaged = Uint8Array.from(stored)
  damaged.fill(7, 10, 40)
  assert.throws(() => decodeDetail(damaged), DetailError)
  assert.throws(() => decodeDetail(Uint8Array.of(9, 1, 2)), /无法识别/)
  // A value that would decompress to far more than its recorded length is stopped at that length.
  const bomb = deflateRawSync(Buffer.alloc(64 * 1024 * 1024))
  const header = Buffer.alloc(5)
  header[0] = 1
  header.writeUInt32LE(1000, 1)
  const before = process.memoryUsage().rss
  assert.throws(() => decodeDetail(Buffer.concat([header, bomb])), DetailError)
  assert.ok(process.memoryUsage().rss - before < 32 * 1024 * 1024)
  // A recorded length beyond the limit is refused before decompressing.
  header.writeUInt32LE(MAX_DETAIL_BYTES + 1, 1)
  assert.throws(() => decodeDetail(Buffer.concat([header, bomb])), /长度异常/)
  // Details too large to read back compressed are stored as text.
  const huge = JSON.stringify({ text: 'z'.repeat(MAX_DETAIL_BYTES) })
  assert.equal(typeof encodeDetail(huge), 'string')
})

test('the log list reads no details; a call whose details cannot be read back shows why, the others are unaffected', async () => {
  const f = fixture()
  try {
    f.logs.write(entry(Date.now() - 2000, true, { auth: true, name: '查询 A' }))
    f.logs.write(entry(Date.now() - 1000, true, { name: '查询 B' }))
    const types = f.db.prepare('SELECT typeof(detail) AS type FROM request_detail_log UNION ALL SELECT typeof(detail) FROM request_auth_log').all()
    assert.deepEqual(types.map(row => row.type), ['blob', 'blob', 'blob'])
    const [second, first] = (await f.call('/admin/logs')).body.items
    assert.deepEqual([first.apiName, second.apiName], ['查询 A', '查询 B'])
    const detail = (await f.call(`/admin/logs/${first.id}/details`)).body
    assert.equal(detail.request.api.name, '查询 A')
    assert.match(detail.request.responseBody, /12345678901234567890\.123456789/)
    assert.equal(detail.externalAuth.response.status, 200)
    f.db.prepare("UPDATE request_detail_log SET detail = x'01ffff0000deadbeef' WHERE log_id = ?").run(second.id)
    const broken = (await f.call(`/admin/logs/${second.id}/details`))
    assert.equal(broken.status, 200)
    assert.equal(broken.body.request, null)
    assert.match(broken.body.requestError, /解压失败/)
    assert.equal((await f.call(`/admin/logs/${first.id}/details`)).body.request.api.name, '查询 A')
    assert.equal((await f.call('/admin/logs')).body.items.length, 2)
    // Text from before 2.4.0 that is not JSON fails the same way, for that call only.
    f.db.prepare("UPDATE request_detail_log SET detail = '{broken' WHERE log_id = ?").run(second.id)
    const text = await f.call(`/admin/logs/${second.id}/details`)
    assert.deepEqual([text.status, text.body.request], [200, null])
    assert.match(text.body.requestError, /不是有效的 JSON/)
    f.db.prepare("UPDATE request_auth_log SET detail = x'01ffff0000deadbeef' WHERE log_id = ?").run(first.id)
    const auth = await f.call(`/admin/logs/${first.id}/details`)
    assert.deepEqual([auth.status, auth.body.externalAuth, auth.body.request.api.name], [200, null, '查询 A'])
    assert.match(auth.body.externalAuthError, /解压失败/)
    assert.equal((await f.call(`/admin/logs/${first.id}/external-auth`)).status, 422)
  } finally { await f.close() }
})

test('an upgraded installation keeps its retention; a new one keeps details of successful calls for 7 days', async () => {
  const fresh = fixture({ LOG_RETENTION_DAYS: '30' })
  try {
    assert.deepEqual(fresh.settings.get(), { requestDays: 30, successDetailDays: 7, failureDetailDays: 30, authDetailDays: 7, syncDays: 30,
      auditDays: 365, sqlDays: 3650, version: 1, updatedAt: null })
  } finally { await fresh.close() }
  const dir = mkdtempSync(join(tmpdir(), 'databridge-log-upgrade-'))
  try {
    const config = loadConfig({ DATA_DIR: dir, LOG_RETENTION_DAYS: '45', AUDIT_RETENTION_DAYS: '200' })
    const db = openDb(config.dbFile)
    await new Auth(db, config).bootstrap()
    db.exec('DELETE FROM log_setting')
    const settings = new LogSettings(db)
    settings.ensure(config)
    assert.deepEqual(settings.get(), { requestDays: 45, successDetailDays: 45, failureDetailDays: 45, authDetailDays: 45, syncDays: 45,
      auditDays: 200, sqlDays: 3650, version: 1, updatedAt: null })
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('cleanup removes details past their retention but keeps the calls, which then say their details expired', async () => {
  const f = fixture()
  try {
    const now = Date.now()
    for (let day = 0; day < 40; day++) {
      f.logs.write(entry(now - day * DAY - 60_000, true, { auth: true }))
      f.logs.write(entry(now - day * DAY - 30_000, false))
    }
    f.logs.write({ ...entry(now - 20 * DAY, true), requestTrace: undefined })
    const current = f.settings.get()
    // Settings are for platform administrators, details cannot outlive their calls, and the version guards changes.
    assert.equal((await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...current, successDetailDays: 40 }) })).status, 400)
    const saved = await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...current, requestDays: 35, successDetailDays: 7,
      failureDetailDays: 20, authDetailDays: 10 }) })
    assert.equal(saved.status, 200)
    assert.equal((await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify(current) })).status, 409)
    const preview = (await f.call('/admin/log-settings/preview')).body
    assert.deepEqual([preview.requests, preview.successDetails, preview.failureDetails, preview.authDetails], [10, 28, 15, 25])
    assert.equal((await f.call('/admin/log-settings/cleanup', { method: 'POST' })).status, 202)
    await f.maintenance.cleanup('SCHEDULED')
    const state = (await f.call('/admin/log-settings')).body.cleanup
    assert.equal(state.running, false)
    assert.deepEqual([state.removed.requests, state.removed.successDetails, state.removed.failureDetails, state.removed.authDetails], [10, 28, 15, 25])
    assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM request_log').get()!.n), 71)
    const items = (await f.call('/admin/logs?limit=500')).body.items as { id: number; at: string; ok: boolean; requestExpired: boolean; hasRequest: boolean }[]
    const old = items.find(item => item.ok && Date.parse(item.at) < now - 8 * DAY && Date.parse(item.at) !== now - 20 * DAY)!
    assert.deepEqual([old.requestExpired, old.hasRequest], [true, false])
    const detail = (await f.call(`/admin/logs/${old.id}/details`)).body
    assert.deepEqual([detail.request, detail.requestExpired, detail.externalAuth, detail.authExpired], [null, true, null, true])
    // A call that never had details is not reported as expired.
    const never = items.find(item => !item.hasRequest && !item.requestExpired)
    assert.ok(never)
    const recentFailure = items.find(item => !item.ok && Date.parse(item.at) > now - 15 * DAY)!
    assert.equal((await f.call(`/admin/logs/${recentFailure.id}/details`)).body.request.status, 504)
    // Recorded in the operation records.
    const audit = (await f.call('/admin/audit?all=true')).body.items.map((item: { action: string }) => item.action)
    assert.ok(audit.includes('立即清理日志') && audit.includes('修改日志与存储设置'))
  } finally { await f.close() }
})

test('calls of SQL APIs keep their statement for their own period, whatever the other periods are', async () => {
  const f = fixture()
  try {
    const now = Date.now()
    const sqlCall = (at: number, ok: boolean): LogEntry => {
      const call = entry(at, ok, { auth: true, name: '自助 SQL' })
      return { ...call, mode: 'SQL', requestTrace: { ...call.requestTrace!, sql: { text: 'SELECT 1', staffNo: 'S000001' } as never } }
    }
    for (const day of [1, 20, 60, 400]) {
      f.logs.write(entry(now - day * DAY, true, { auth: true }))
      f.logs.write(sqlCall(now - day * DAY, true))
      f.logs.write(sqlCall(now - day * DAY - 1000, false))
    }
    const current = f.settings.get()
    const saved = await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...current, requestDays: 30, successDetailDays: 7,
      failureDetailDays: 7, authDetailDays: 7, sqlDays: 365, confirmSqlShorten: true }) })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.settings.sqlDays, 365)
    const preview = (await f.call('/admin/log-settings/preview')).body
    // Other calls: 60 and 400 days go, the 20-day one loses its details. SQL calls: only the 400-day ones go;
    // the identity verification details of the others past 7 days still go.
    assert.deepEqual([preview.requests, preview.sqlRequests, preview.successDetails, preview.failureDetails, preview.authDetails], [2, 2, 1, 0, 5])
    await f.maintenance.cleanup('MANUAL')
    const removed = f.maintenance.cleanupStatus().removed
    assert.deepEqual([removed.requests, removed.sqlRequests, removed.successDetails, removed.failureDetails, removed.authDetails], [2, 2, 1, 0, 5])
    const left = f.db.prepare(`SELECT l.mode, l.at, d.log_id IS NOT NULL AS detail, a.log_id IS NOT NULL AS auth FROM request_log l
      LEFT JOIN request_detail_log d ON d.log_id = l.id LEFT JOIN request_auth_log a ON a.log_id = l.id ORDER BY l.id`).all() as
      { mode: string; at: string; detail: number; auth: number }[]
    const days = (at: string) => Math.round((now - Date.parse(at)) / DAY)
    const sqlRows = left.filter(row => row.mode === 'SQL')
    assert.deepEqual(sqlRows.map(row => days(row.at)).sort((a, b) => a - b), [1, 1, 20, 20, 60, 60])
    assert.ok(sqlRows.every(row => row.detail === 1))
    assert.deepEqual(left.filter(row => row.mode !== 'SQL').map(row => [days(row.at), row.detail]).sort(), [[1, 1], [20, 0]])
    // The statement can still be read from the log.
    const items = (await f.call('/admin/logs?limit=500')).body.items as { id: number; mode: string; at: string }[]
    const oldest = items.filter(item => item.mode === 'SQL').sort((a, b) => a.at.localeCompare(b.at))[0]
    assert.equal((await f.call(`/admin/logs/${oldest.id}/details`)).body.request.sql.text, 'SELECT 1')
    const bounds = await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...saved.body.settings, sqlDays: 3651 }) })
    assert.equal(bounds.status, 400)
  } finally { await f.close() }
})

test('SQL calls can be kept for good; shortening their retention needs a confirmation and says what goes', async () => {
  const f = fixture()
  try {
    const now = Date.now()
    const sqlCall = (at: number, testBy?: string): LogEntry => {
      const call = entry(at, true, { name: '自助 SQL' })
      return { ...call, mode: 'SQL', testBy, requestTrace: { ...call.requestTrace!, sql: { text: 'SELECT 1', staffNo: 'S000001' } as never } }
    }
    for (const days of [10, 400, 4000]) {
      f.logs.write(sqlCall(now - days * DAY))
      f.logs.write(sqlCall(now - days * DAY - 1000, 'admin'))
      f.logs.write(entry(now - days * DAY, true))
    }
    const current = f.settings.get()
    // For good: nothing of SQL calls goes, scheduled or manual, whatever the other periods are.
    const forever = await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...current, requestDays: 1, successDetailDays: 1,
      failureDetailDays: 1, authDetailDays: 1, sqlDays: 0 }) })
    assert.deepEqual([forever.status, forever.body.settings.sqlDays], [200, 0])
    assert.equal((await f.call('/admin/log-settings/preview')).body.sqlRequests, 0)
    await f.maintenance.cleanup('SCHEDULED')
    assert.equal((await f.call('/admin/log-settings/cleanup', { method: 'POST' })).status, 202)
    await f.maintenance.cleanup('SCHEDULED') // waits for the manual one
    const kept = () => f.db.prepare("SELECT count(*) AS n FROM request_log l JOIN request_detail_log d ON d.log_id = l.id WHERE l.mode = 'SQL'").get()!.n
    assert.equal(kept(), 6)
    assert.equal(Number(f.db.prepare("SELECT count(*) AS n FROM request_log WHERE mode IS NOT 'SQL'").get()!.n), 0)
    // Shortening: the page asks with the count it would remove, and the server needs the confirmation.
    const settings = (await f.call('/admin/log-settings')).body.settings
    assert.equal((await f.call('/admin/log-settings/preview?sqlDays=365')).body.sqlRequests, 4)
    const refused = await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...settings, sqlDays: 365 }) })
    assert.deepEqual([refused.status, /请确认/.test(refused.body.message)], [400, true])
    assert.equal((await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...settings, sqlDays: 365, confirmSqlShorten: true }) })).status, 200)
    // Lengthening, or keeping for good again, needs none.
    const shorter = (await f.call('/admin/log-settings')).body.settings
    assert.equal((await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...shorter, sqlDays: 0 }) })).status, 200)
    assert.equal((await f.call('/admin/log-settings', { method: 'PUT', body: JSON.stringify({ ...shorter, sqlDays: 3650, version: shorter.version + 1 }) })).status, 400)
    await f.maintenance.cleanup('MANUAL')
    assert.equal(kept(), 6)
  } finally { await f.close() }
})

test('an installation upgraded from 2.4.1 keeps its SQL calls and settings, and starts keeping SQL calls for 3650 days', async () => {
  const f = fixture({ LOG_RETENTION_DAYS: '30' })
  const now = Date.now()
  try {
    const old = { ...entry(now - 20 * DAY, true), mode: 'SQL' }
    f.logs.write(old)
    f.logs.write(entry(now - 20 * DAY, true))
    f.db.exec("UPDATE log_setting SET request_days = 45, success_detail_days = 10")
    undoV25(f.db)
    f.db.exec('PRAGMA user_version = 26')
    f.db.close()
    const db = openDb(f.config.dbFile)
    try {
      const settings = new LogSettings(db)
      settings.ensure(f.config)
      assert.deepEqual([settings.get().requestDays, settings.get().successDetailDays, settings.get().sqlDays], [45, 10, 3650])
      const rows = db.prepare('SELECT mode, test_by AS testBy FROM request_log ORDER BY id').all()
      assert.deepEqual(rows.map(row => [row.mode, row.testBy]), [['SQL', null], ['REALTIME', null]])
      const maintenance = new LogMaintenance(db, settings)
      await maintenance.cleanup('SCHEDULED')
      // The SQL call keeps its statement past the 10 days other successful calls keep theirs.
      assert.deepEqual(db.prepare('SELECT l.mode FROM request_log l JOIN request_detail_log d ON d.log_id = l.id').all().map(row => row.mode), ['SQL'])
      await maintenance.close()
    } finally { db.close() }
  } finally { await f.close().catch(() => {}) }
})

test('details from before 2.4.0 are compressed in the background, can be paused and resumed, and read back the same', async () => {
  const f = fixture()
  try {
    const now = Date.now()
    for (let i = 0; i < 700; i++) f.logs.write(entry(now - (700 - i) * 1000, i % 3 !== 0, { auth: i % 2 === 0, name: `接口 ${i % 5}` }))
    // As 2.3.1 stored them: JSON text, and no API name with the call.
    for (const table of ['request_detail_log', 'request_auth_log']) {
      for (const row of f.db.prepare(`SELECT log_id, detail FROM ${table}`).all() as { log_id: number; detail: Uint8Array }[]) {
        f.db.prepare(`UPDATE ${table} SET detail = ? WHERE log_id = ?`).run(decodeDetail(row.detail), row.log_id)
      }
    }
    f.db.exec('UPDATE request_log SET api_name = NULL')
    const ids = (f.db.prepare('SELECT id FROM request_log ORDER BY id').all() as { id: number }[]).map(row => row.id)
    const pick = [ids[0], ids[350], ids[699]]
    const before = await Promise.all(pick.map(async id => (await f.call(`/admin/logs/${id}/details`)).body))
    const names = (await f.call('/admin/logs?limit=500')).body.items.map((item: { apiName: string }) => item.apiName)

    const started = (await f.call('/admin/log-settings/compression/start', { method: 'POST' })).body.compression
    assert.equal(started.status, 'RUNNING')
    const paused = (await f.call('/admin/log-settings/compression/pause', { method: 'POST' })).body.compression
    assert.equal(paused.status, 'PAUSED')
    assert.ok(paused.processed < 700)
    f.maintenance.startCompression()
    for (let i = 0; i < 500 && f.maintenance.compressionStatus().status === 'RUNNING'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const done = f.maintenance.compressionStatus()
    assert.deepEqual([done.status, done.processed, done.total], ['DONE', 700, 700])
    assert.ok(done.bytesAfter > 0 && done.bytesAfter < done.bytesBefore * 0.6, `${done.bytesAfter} of ${done.bytesBefore}`)
    assert.equal(Number(f.db.prepare("SELECT count(*) AS n FROM request_detail_log WHERE typeof(detail) = 'text'").get()!.n), 0)
    assert.deepEqual(await Promise.all(pick.map(async id => (await f.call(`/admin/logs/${id}/details`)).body)), before)
    assert.deepEqual((await f.call('/admin/logs?limit=500')).body.items.map((item: { apiName: string }) => item.apiName), names)
    assert.ok(names.every((name: string) => /^接口 \d$/.test(name)))
  } finally { await f.close() }
})

test('log and storage settings are for platform administrators only', async () => {
  const f = fixture()
  try {
    await f.call('/admin/log-settings')
    await f.auth.createUser({ username: 'tenantadmin', password: 'tenant-admin-password' })
    f.db.prepare("INSERT INTO tenant_member (tenant_id, username, role, created_at) VALUES (1, 'tenantadmin', 'ADMIN', 'now')").run()
    const token = await f.auth.login('tenantadmin', 'tenant-admin-password', 'test')
    for (const [method, path] of [['GET', '/admin/log-settings'], ['POST', '/admin/log-settings/cleanup'], ['POST', '/admin/log-settings/compression/start']]) {
      const response = await f.app.request(path, { method, headers: { Cookie: `databridge_session=${token}`, 'X-Requested-With': 'DataBridge' } })
      assert.equal(response.status, 403, `${method} ${path}`)
    }
  } finally { await f.close() }
})
