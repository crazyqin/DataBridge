import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { Checkpointer } from '../server/checkpoint.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

test('the monitor shows storage, the process, background work and response times to platform administrators only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-monitor-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-monitor-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const checkpointer = new Checkpointer(db, config.dbFile)
  const app = createApp({ config, db, auth, sources, apis, logs, checkpointer })
  try {
    await auth.bootstrap()
    const token = await auth.login('admin', 'synthetic-monitor-password', 'test')
    const call = async (path: string, method = 'GET', session = token) => {
      const response = await app.request(path, { method, headers: { Cookie: `databridge_session=${session}`, 'X-Requested-With': 'DataBridge' } })
      return { status: response.status, body: await response.json() }
    }
    const api = apis.save(DEFAULT_TENANT, undefined, { name: '查询', code: 'q', path: '/open/q', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
      fields: [{ name: 'a', type: 'string' }] })
    const now = Date.now()
    for (let i = 1; i <= 100; i++) {
      logs.write({ requestId: `r${i}`, tenantId: DEFAULT_TENANT, at: new Date(now - i * 1000).toISOString(), apiId: api.id, mode: 'MANUAL', elapsedMs: i,
        rowCount: 1, ok: i % 10 !== 0, error: null, requestTrace: { method: 'GET', path: '/open/q', api: { name: '查询' }, body: 'x'.repeat(3000) } as never })
    }
    // A call older than a day is not counted.
    logs.write({ requestId: 'old', tenantId: DEFAULT_TENANT, at: new Date(now - 2 * 86_400_000).toISOString(), apiId: api.id, mode: 'MANUAL',
      elapsedMs: 99999, rowCount: 0, ok: true, error: null })

    const { status, body } = await call('/admin/monitor')
    assert.equal(status, 200)
    assert.ok(body.storage.dbBytes > 0 && body.storage.wal.logBytes !== null && body.storage.disk.freeBytes > 0)
    assert.ok(body.process.rssBytes > 0 && body.process.heapUsedBytes > 0)
    assert.equal(body.checkpoint.state, 'running')
    assert.deepEqual(Object.keys(body.tasks).sort(), ['apiRemovals', 'backups', 'cleanups', 'exports', 'indexBuilds', 'logCleanup', 'logCompression', 'syncs', 'tenantDeletions'])
    const latency = body.latency.apis.find((row: { apiId: number }) => row.apiId === api.id)
    assert.deepEqual([latency.calls, latency.failed, latency.p50, latency.p95, latency.p99, latency.max], [100, 10, 50, 95, 99, 100])

    // The space per table is worked out on request, in the background.
    assert.equal((await call('/admin/monitor/storage')).body.report, null)
    assert.equal((await call('/admin/monitor/storage', 'POST')).status, 202)
    let storage = (await call('/admin/monitor/storage')).body
    for (let i = 0; i < 200 && storage.running; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      storage = (await call('/admin/monitor/storage')).body
    }
    assert.equal(storage.error, null)
    assert.ok(storage.report.objects.some((row: { table: string }) => row.table === 'request_log'))
    const details = storage.report.details.find((row: { table: string }) => row.table === 'request_detail_log')
    assert.deepEqual([details.rows, details.compressed], [100, 100])
    assert.ok(details.jsonBytes > 3000 * 100 && details.storedBytes < details.jsonBytes / 5)

    // Tenant administrators do not see it.
    await auth.createUser({ username: 'tenantadmin', password: 'tenant-admin-password' })
    db.prepare("INSERT INTO tenant_member (tenant_id, username, role, created_at) VALUES (1, 'tenantadmin', 'ADMIN', 'now')").run()
    const other = await auth.login('tenantadmin', 'tenant-admin-password', 'test')
    assert.equal((await call('/admin/monitor', 'GET', other)).status, 403)
    assert.equal((await call('/admin/monitor/storage', 'POST', other)).status, 403)
  } finally {
    apis.stopSchedules(); await apis.close(); await checkpointer.stop(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
