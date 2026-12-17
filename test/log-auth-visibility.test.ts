import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storedDetails } from './details.ts'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Exports } from '../server/exports.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

// Who reads the identity service details of a logged call:
//                          platform admin   tenant admin    member
//   the tenant's own       details          details         outcome
//   another tenant shares  details          outcome         outcome

const CALLER_TOKEN = 'caller-token-0123456789abcdef'
const CLIENT_SECRET = 'shared-client-secret-0123456789'
const ISSUED_TOKEN = 'issued-access-token-0123456789'
const OWN_SECRET = 'own-client-secret-0123456789'
const SECRETS = [CALLER_TOKEN, CLIENT_SECRET, ISSUED_TOKEN, OWN_SECRET]

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-auth-log-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db), exports = new Exports(config), app = createApp({ config, db, auth, sources, apis, logs, exports })
  async function session(username: string, password: string) {
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }),
      headers: { 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' } })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return async (method: string, path: string, body?: unknown, tenant?: string) => {
      const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
        'X-Requested-With': 'DataBridge', cookie, 'Content-Type': 'application/json', ...(tenant ? { 'X-DataBridge-Tenant': tenant } : {}) } })
      const text = await response.text()
      return { status: response.status, json: text ? JSON.parse(text) : undefined }
    }
  }
  return { db, auth, apis, logs, exports, app, session, async close() {
    await exports.close(); apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}

const verifier = (url: string, extra: object = {}) => ({ url, method: 'POST', inputHeader: 'Authorization', inputPrefix: 'Bearer ',
  tokenLocation: 'header', tokenName: 'Authorization', tokenPrefix: 'Bearer ', successPath: 'active', successValue: true,
  bindings: [{ name: '_auth_staff_code', path: 'staff', type: 'string' }], ...extra })
const manual = (code: string, authConnectionId: number) => ({ name: code, code, path: `/open/sales/${code}`, mode: 'MANUAL', auth: 'EXTERNAL',
  authConnectionId, accessPolicy: { enabled: false }, fields: [{ name: 'id', type: 'string' }], enabled: true })

test('identity service details in call logs follow who owned the service when the call was made', async t => {
  const f = fixture()
  // The identity services answer with business fields beside a token and a session cookie; a failure can be chosen.
  let answer: 'ok' | 'rejected' | 'unreachable' = 'ok'
  t.mock.method(globalThis, 'fetch', async () => {
    if (answer === 'unreachable') throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
    return Response.json({ active: answer === 'ok', staff: '0001', name: '张三', unit: '城区',
      data: { org: { path: '公司/城区分公司' }, credentials: { access_token: ISSUED_TOKEN, refreshToken: ISSUED_TOKEN } } },
    { headers: { 'Set-Cookie': `session=${ISSUED_TOKEN}` } })
  })
  try {
    await f.auth.bootstrap()
    const admin = await f.session('admin', 'synthetic-admin-password')
    for (const username of ['bob', 'carol']) assert.equal((await admin('POST', '/admin/users', { username, password: `${username}-password-12` })).status, 201)
    const sales = (await admin('POST', '/admin/tenants', { code: 'sales', name: '销售', adminUsername: 'bob' })).json
    assert.equal((await admin('POST', '/admin/members', { username: 'carol', role: 'MEMBER' }, 'sales')).status, 201)
    // The default tenant shares its UAP, which sends a client secret in its request body; sales also has its own.
    const shared = (await admin('POST', '/admin/connections', { name: 'UAP', kind: 'EXTERNAL_AUTH', shared: true,
      config: verifier('https://uap.shared.example/verify', { body: { clientId: 'databridge', clientSecret: CLIENT_SECRET } }) })).json
    const bob = await f.session('bob', 'bob-password-12'), carol = await f.session('carol', 'carol-password-12')
    const own = (await bob('POST', '/admin/connections', { name: '自建验证', kind: 'EXTERNAL_AUTH', config: verifier('https://auth.sales.example/verify', { body: { clientId: 'sales', clientSecret: OWN_SECRET } }) }, 'sales')).json
    const viaShared = (await bob('POST', '/admin/apis', manual('via_shared', shared.id), 'sales')).json
    const viaOwn = (await bob('POST', '/admin/apis', manual('via_own', own.id), 'sales')).json
    const stillShared = (await bob('POST', '/admin/apis', manual('still_shared', shared.id), 'sales')).json
    for (const api of [viaShared, viaOwn]) {
      assert.equal((await f.app.request(api.path, { headers: { Authorization: `Bearer ${CALLER_TOKEN}` } })).status, 200)
    }
    const logIds = Object.fromEntries(f.logs.list({ tenantId: sales.id, unrouted: false }, {}).items.map(item => [item.apiId === viaShared.id ? 'shared' : 'own', item.id]))

    // Stored: both with details and the owner at the time; the shared one with every secret redacted.
    const stored = (id: number) => ({ detail: storedDetails(f.db, 'request_auth_log', id)[0] })
    const sharedRow = stored(logIds.shared).detail, ownRow = stored(logIds.own).detail
    assert.deepEqual([JSON.parse(sharedRow).ownerTenantId, JSON.parse(sharedRow).connectionId], [DEFAULT_TENANT, shared.id])
    assert.deepEqual([JSON.parse(ownRow).ownerTenantId, JSON.parse(ownRow).connectionId], [sales.id, own.id])
    assert.ok(JSON.parse(sharedRow).request && JSON.parse(sharedRow).response && JSON.parse(sharedRow).checks.length)
    // One redaction for both: no token, secret or cookie in the database, in headers, bodies or nested JSON...
    for (const row of [sharedRow, ownRow]) {
      for (const secret of SECRETS) assert.doesNotMatch(row, new RegExp(secret), secret)
      // ...while what troubleshooting needs stays: identity fields, organization, result and condition checks.
      for (const kept of ['0001', '张三', '城区', '公司/城区分公司', 'clientId']) assert.match(row, new RegExp(kept), kept)
      const trace = JSON.parse(row)
      assert.deepEqual([trace.ok, trace.redacted, trace.checks[0].matched, trace.response.headers['set-cookie']], [true, true, true, '[REDACTED]'])
    }

    const details = (read: typeof admin) => async (id: number) => {
      const [single, combined] = [await read('GET', `/admin/logs/${id}/external-auth`, undefined, 'sales'), await read('GET', `/admin/logs/${id}/details`, undefined, 'sales')]
      assert.deepEqual(single.json, combined.json.externalAuth) // the two routes agree
      return single.json
    }
    const full = (trace: { request: unknown; response: unknown; detailsHidden?: boolean }) => trace.request !== null && trace.response !== null && !trace.detailsHidden
    // Platform administrator: details of both.
    for (const id of [logIds.shared, logIds.own]) assert.ok(full(await details(admin)(id)))
    // Tenant administrator: the own service's details; the shared one's outcome.
    assert.ok(full(await details(bob)(logIds.own)))
    const outcome = await details(bob)(logIds.shared)
    assert.deepEqual([outcome.ok, outcome.request, outcome.response, outcome.checks, outcome.redacted, outcome.detailsHidden], [true, null, null, [], true, true])
    assert.match(outcome.detail, /平台管理员/)
    assert.doesNotMatch(JSON.stringify(outcome), /uap\.shared|城区/)
    // Member: the outcome of both.
    for (const id of [logIds.shared, logIds.own]) {
      const seen = await details(carol)(id)
      assert.deepEqual([seen.ok, seen.request, seen.response, seen.detailsHidden], [true, null, null, true])
    }

    // Real failures keep their diagnostics for those who may read them: withheld is not the same as not sent.
    for (const [mode, status] of [['rejected', 401], ['unreachable', 502]] as const) {
      answer = mode
      assert.equal((await f.app.request(viaOwn.path, { headers: { Authorization: `Bearer ${CALLER_TOKEN}` } })).status, status)
      const failed = await details(bob)(f.logs.list({ tenantId: sales.id, unrouted: false }, {}).items[0].id)
      assert.deepEqual([failed.ok, failed.detailsHidden, failed.request !== null], [false, undefined, true], mode)
      if (mode === 'rejected') assert.deepEqual([failed.response.status, failed.checks[0].matched], [200, false])
      else assert.deepEqual([failed.response, /ECONNREFUSED/.test(failed.detail)], [null, true])
    }
    answer = 'ok'

    // The owner at the time decides, not the API's connection now.
    f.db.prepare('UPDATE api SET auth_connection_id = ? WHERE id = ?').run(own.id, viaShared.id)
    assert.equal((await details(bob)(logIds.shared)).request, null)
    assert.ok(full(await details(admin)(logIds.shared)))

    // Logs from before 2.2.2 have no owner: a shared service's were stored as the outcome, the tenant's own in full.
    const historic = (detail: object, apiId = viaOwn.id) => {
      f.logs.write({ tenantId: sales.id, requestId: `old-${Math.random()}`, at: new Date().toISOString(), apiId, mode: 'MANUAL',
        elapsedMs: 1, rowCount: 0, ok: true, error: null, externalAuthTrace: detail as never, requestTrace: { method: 'GET', path: '/open/sales/via_own' } as never })
      return f.logs.list({ tenantId: sales.id, unrouted: false }, {}).items[0].id
    }
    const { ownerTenantId: _o, connectionId: _c, ...legacyOwn } = JSON.parse(ownRow)
    const oldOwn = historic(legacyOwn)
    const oldShared = historic({ at: legacyOwn.at, elapsedMs: 3, ok: true, error: null, redacted: true, detail: '身份服务由其他租户共享', request: null, response: null, checks: [] })
    assert.ok(full(await details(bob)(oldOwn)))
    for (const read of [admin, bob]) {
      const seen = await details(read)(oldShared)
      assert.deepEqual([seen.request, seen.detailsHidden], [null, true]) // nothing to restore; withheld, not unsent
    }
    // 1.11 and 1.12 stored a shared service's details in full: its owner is taken from the service the API uses.
    const v111 = historic({ ...legacyOwn, request: { ...legacyOwn.request, url: 'https://uap.shared.example/verify' } }, stillShared.id)
    assert.ok(full(await details(admin)(v111)))
    assert.equal((await details(bob)(v111)).request, null)

    // The tenant's export holds what its administrators may read.
    const job = await f.exports.start({ tenantId: sales.id, code: 'sales' })
    for (let i = 0; i < 1000 && f.exports.get({ tenantId: sales.id, code: 'sales' }, job.id).status === 'RUNNING'; i++) await delay(10)
    const { stream } = await f.exports.download({ tenantId: sales.id, code: 'sales' }, job.id)
    const tar = gunzipSync(Buffer.from(await new Response(stream).arrayBuffer()))
    const exported = new Map<number, { request: unknown; detail: string | null }>()
    for (let offset = 0; offset < tar.length && tar[offset];) {
      const name = tar.subarray(offset, offset + 100).toString().replace(/\0.*$/, '')
      const size = parseInt(tar.subarray(offset + 124, offset + 136).toString().replace(/\0.*$/, ''), 8)
      if (name === 'tables/request_auth_log.jsonl') {
        for (const line of tar.subarray(offset + 512, offset + 512 + size).toString().trim().split('\n')) {
          const row = JSON.parse(line)
          exported.set(row.log_id, JSON.parse(row.detail))
        }
      }
      offset += 512 + Math.ceil(size / 512) * 512
    }
    assert.ok(exported.get(logIds.own)!.request)
    for (const secret of SECRETS) assert.doesNotMatch(JSON.stringify([...exported.values()]), new RegExp(secret), secret)
    assert.match(JSON.stringify(exported.get(logIds.own)), /张三/)
    assert.equal(exported.get(v111)!.request, null)
    assert.equal(exported.get(logIds.shared)!.request, null)
    assert.match(exported.get(logIds.shared)!.detail!, /平台管理员/)
    assert.doesNotMatch(JSON.stringify([...exported.values()]), /uap\.shared/)
  } finally {
    await f.close()
  }
})
