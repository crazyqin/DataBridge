import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { logTraceFor } from '../server/auth-diagnostics.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

test('a tenant whose identity service is slow uses up only its own verification slots', async () => {
  // Answers after a delay given in the credential, so one service can be slow for one tenant only.
  const verifier = createServer((request, response) => {
    const delay = Number((request.headers.authorization ?? '').replace('Bearer ', '')) || 0
    setTimeout(() => response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"active":true}'), delay)
  })
  await new Promise<void>(resolve => verifier.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(verifier.address() as AddressInfo).port}/verify`
  const dir = mkdtempSync(join(tmpdir(), 'databridge-isolation-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none'), MAX_CONCURRENT_QUERIES: '2' })
  const db = openDb(config.dbFile), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs: new Logs(db) })
  try {
    const api = (tenantId: number, path: string) => {
      const identity = apis.connections.save(tenantId, undefined, { name: 'identity', kind: 'EXTERNAL_AUTH',
        config: { url, method: 'GET', inputHeader: 'Authorization', inputPrefix: 'Bearer ', successPath: 'active', successValue: true, bindings: [] } })
      return apis.save(tenantId, undefined, { name: path, code: path.slice(6).replaceAll('/', '_'), path, mode: 'MANUAL', auth: 'EXTERNAL',
        authConnectionId: identity.id, accessPolicy: { enabled: false }, enabled: true, fields: [{ name: 'id', type: 'string' }] })
    }
    const slow = apis.tenants.create({ code: 'slow', name: 'Slow' })
    const busy = apis.tenants.create({ code: 'busy', name: 'Busy', maxConcurrentQueries: 1 })
    api(1, '/open/fast'); api(slow.id, '/open/slow/a'); api(busy.id, '/open/busy/a')
    const call = async (path: string, delay: number) => (await app.request(path, { headers: { Authorization: `Bearer ${delay}` } })).status

    // The slow tenant fills its two slots (MAX_CONCURRENT_QUERIES); a third call of its own is turned away...
    const hanging = [call('/open/slow/a', 400), call('/open/slow/a', 400)]
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await call('/open/slow/a', 0), 503)
    // ...while the default tenant still gets both of its own.
    assert.deepEqual(await Promise.all([call('/open/fast', 0), call('/open/fast', 0)]), [200, 200])
    // A tenant's own limit applies to it alone.
    const held = call('/open/busy/a', 300)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await call('/open/busy/a', 0), 503)
    assert.deepEqual(await Promise.all([...hanging, held]), [200, 200, 200])
    // Slots are given back.
    assert.equal(await call('/open/slow/a', 0), 200)
  } finally {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
    verifier.close(); rmSync(dir, { recursive: true, force: true })
  }
})

test('calls through another tenant\'s shared identity service log redacted details that only platform administrators read', async () => {
  const verifier = createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'application/json', 'X-Upstream': 'private-marker' })
    .end('{"active":true,"secret_profile":"private-marker"}'))
  await new Promise<void>(resolve => verifier.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(verifier.address() as AddressInfo).port}/private-path?app=private-marker`
  const dir = mkdtempSync(join(tmpdir(), 'databridge-shared-trace-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db)
  const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs })
  try {
    const settings = { url, method: 'GET', inputHeader: 'Authorization', inputPrefix: 'Bearer ', successPath: 'active', successValue: true,
      headers: { 'X-App-Code': 'private-marker' }, bindings: [] }
    const shared = apis.connections.save(DEFAULT_TENANT, undefined, { name: 'UAP', kind: 'EXTERNAL_AUTH', shared: true, config: settings }, { platformAdmin: true })
    const sales = apis.tenants.create({ code: 'sales', name: 'Sales' })
    const own = apis.connections.save(sales.id, undefined, { name: 'own', kind: 'EXTERNAL_AUTH', config: settings })
    const api = (authConnectionId: number, path: string) => apis.save(sales.id, undefined, { name: path, code: path.slice(6).replaceAll('/', '_'), path,
      mode: 'MANUAL', auth: 'EXTERNAL', authConnectionId, accessPolicy: { enabled: false }, enabled: true, fields: [{ name: 'id', type: 'string' }] })
    api(shared.id, '/open/sales/shared'); api(own.id, '/open/sales/own')
    for (const path of ['/open/sales/shared', '/open/sales/own']) {
      assert.equal((await app.request(path, { headers: { Authorization: 'Bearer caller-token' } })).status, 200)
    }
    const view = { tenantId: sales.id, unrouted: false }
    const [ownCall, sharedCall] = logs.list(view, {}).items
    // Stored with its details, the owner at the time and secrets redacted; readers get what logTraceFor allows.
    const sharedTrace = logs.detail(view, sharedCall.id).externalAuth!
    assert.deepEqual([sharedTrace.ok, sharedTrace.ownerTenantId, sharedTrace.redacted], [true, DEFAULT_TENANT, true])
    assert.ok(JSON.stringify(sharedTrace).includes('private-path'))
    assert.ok(!JSON.stringify(sharedTrace).includes('caller-token'))
    assert.equal((sharedTrace.response!.body ?? '').includes('"secret_profile": "[REDACTED]"'), true, sharedTrace.response!.body!)
    const reader = (role: 'ADMIN' | 'MEMBER', platformAdmin = false) => ({ tenantId: sales.id, role, platformAdmin })
    assert.ok(logTraceFor(sharedTrace, reader('ADMIN', true)).request)
    for (const role of ['ADMIN', 'MEMBER'] as const) assert.ok(!JSON.stringify(logTraceFor(sharedTrace, reader(role))).includes('private'))
    // The tenant's own service keeps its full diagnostics for its administrators.
    const ownTrace = logs.detail(view, ownCall.id).externalAuth!
    assert.ok(JSON.stringify(logTraceFor(ownTrace, reader('ADMIN'))).includes('private-marker'))
    assert.ok(!JSON.stringify(logTraceFor(ownTrace, reader('MEMBER'))).includes('private'))
  } finally {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close()
    verifier.close(); rmSync(dir, { recursive: true, force: true })
  }
})
