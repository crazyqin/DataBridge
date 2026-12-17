import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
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
import { HttpError } from '../server/errors.ts'
import { parse, stringify, type JsonObject } from '../server/json.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { ExternalAuth, validateExternalAuth, type ExternalAuthConfig } from '../server/external-auth.ts'
import type { ExternalAuthTrace } from '../server/auth-diagnostics.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

async function provider(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}/verify`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

function fixture(env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-identity-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'test-admin-password', WEB_DIR: join(dir, 'none'), ...env })
  const db = openDb(config.dbFile)
  const auth = new Auth(db, config)
  const sources = new Sources(db, config)
  const apis = new Apis(db, sources, config)
  const app = createApp({ config, db, auth, sources, apis, logs: new Logs(db) })
  return {
    config, db, auth, sources, apis, app,
    async close() {
      apis.stopSchedules()
      await sources.closeAll()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const authConfig = (url: string, overrides: JsonObject = {}): JsonObject => ({
  url, inputHeader: 'X-Access-Token', tokenName: 'X-Access-Token', successPath: 'active', successValue: true,
  bindings: [{ name: '_auth_subject', path: 'subject', type: 'string' }], ...overrides,
})

const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected

/** APIs reference identity services saved as connections; returns the connection ID. */
const identityConnection = (f: ReturnType<typeof fixture>, config: JsonObject, name = 'identity') =>
  f.apis.connections.save(DEFAULT_TENANT, undefined, { name, kind: 'EXTERNAL_AUTH', config }).id

const signingHeaders: JsonObject = {
  'X-Call-Time': { type: 'timestamp', unit: 'milliseconds' },
  'X-Digest': { type: 'digest', algorithm: 'md5', encoding: 'hex', parts: [
    { type: 'literal', value: 'example-client' },
    { type: 'digest', algorithm: 'md5', encoding: 'hex', parts: [{ type: 'literal', value: 'päss secret ' }] },
    { type: 'timestamp', unit: 'milliseconds' },
  ] },
}

test('verification diagnostics show response failures and conditions while redacting credentials', async t => {
  const settings = validateExternalAuth(authConfig('https://identity.example.com/verify?audience=orders', {
    method: 'GET', tokenLocation: 'query', tokenName: 'userToken', inputPrefix: 'Bearer ',
    headers: { 'X-Service-Key': 'private-service-key', 'X-Client-Id': 'example-client' },
    dynamicHeaders: signingHeaders, successPath: 'code', successValue: 200,
    successConditions: [{ path: 'data.state', value: 'A' }], bindings: [],
  }))
  let upstreamStatus = 200
  let upstreamBody = '{"code":200,"data":{"state":"A","token":"rotated-private-token","password":"private-password"}}'
  let failure: Error | undefined
  t.mock.method(globalThis, 'fetch', async () => {
    if (failure) throw failure
    return new Response(upstreamBody, { status: upstreamStatus, headers: {
      'Content-Type': 'application/json', 'Set-Cookie': 'session=private-cookie',
      'Location': 'https://identity.example.com/next?userToken=redirect-private-token',
    } })
  })
  const verifier = new ExternalAuth(20)
  let trace: ExternalAuthTrace | undefined
  const verify = () => verifier.verify(settings, 'Bearer a+b/c=&admin=true', value => { trace = value })
  await t.test('successful signing requests and response tokens are redacted', async () => {
    assert.deepEqual(await verify(), {})
    assert.equal(trace!.ok, true)
    assert.equal(trace!.request!.headers['x-call-time'].length, 13)
    assert.equal(trace!.request!.headers['x-client-id'], 'example-client')
    assert.equal(trace!.request!.headers['x-digest'], '[REDACTED]')
    assert.equal(trace!.request!.headers['x-service-key'], '[REDACTED]')
    assert.equal(trace!.response!.headers['set-cookie'], '[REDACTED]')
    assert.deepEqual(trace!.checks.map(check => [check.path, check.actual, check.matched]), [['code', 200, true], ['data.state', 'A', true]])
    assert.doesNotMatch(JSON.stringify(trace), /a\+b\/c=|rotated-private-token|private-password|private-service-key|private-cookie|redirect-private-token|päss secret/)
  })
  await t.test('HTTP failures retain status and a bounded response preview', async () => {
    upstreamStatus = 500
    upstreamBody = '{"msg":"provider unavailable","token":"rotated-private-token"}'
    await assert.rejects(verify(), status(502))
    assert.equal(trace!.response!.status, 500)
    assert.match(trace!.detail!, /HTTP 500.*HTTP 200/)
    assert.match(trace!.response!.body!, /provider unavailable/)
    assert.doesNotMatch(trace!.response!.body!, /rotated-private-token/)
    upstreamBody = 'x'.repeat(100_000)
    await assert.rejects(verify(), status(502))
    assert.equal(trace!.response!.truncated, true)
    assert.ok(Buffer.byteLength(trace!.response!.body!) <= 8192)
  })
  await t.test('malformed JSON and missing or wrong state have specific diagnostics', async () => {
    upstreamStatus = 200
    upstreamBody = '<html>identity gateway failure</html>'
    await assert.rejects(verify(), status(502))
    assert.match(trace!.detail!, /不是有效 JSON/)
    assert.match(trace!.response!.body!, /identity gateway failure/)
    upstreamBody = '{"code":200,"data":{"state":"D"}}'
    await assert.rejects(verify(), status(401))
    assert.deepEqual(trace!.checks.map(check => check.matched), [true, false])
    assert.equal(trace!.checks[1].actual, 'D')
    upstreamBody = '{"code":200,"data":{}}'
    await assert.rejects(verify(), status(502))
    assert.equal(trace!.checks[1].exists, false)
    assert.match(trace!.detail!, /data.state/)
  })
  await t.test('redirects and connection failures provide actionable admin details', async () => {
    upstreamStatus = 302
    upstreamBody = 'redirected'
    await assert.rejects(verify(), status(502))
    assert.equal(trace!.response!.status, 302)
    assert.match(trace!.detail!, /未跟随重定向/)
    const cause = Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' })
    failure = new TypeError('fetch failed', { cause })
    await assert.rejects(verify(), status(502))
    assert.equal(trace!.response, null)
    assert.match(trace!.detail!, /ENOTFOUND/)
  })
})

test('admin identity tests and persisted call details are available without exposing traces to callers', async t => {
  let responseStatus = 500
  let responseBody = '{"msg":"upstream failure details","token":"private-rotated-token"}'
  let calls = 0
  const upstream = await provider((_req, res) => {
    calls++
    res.writeHead(responseStatus, { 'Content-Type': 'application/json' })
    res.end(responseBody)
  })
  const f = fixture()
  const logs = new Logs(f.db)
  const definition = authConfig(upstream.url, { method: 'GET', tokenLocation: 'query', tokenName: 'userToken',
    successPath: 'code', successValue: 200, successConditions: [{ path: 'data.state', value: 'A' }], bindings: [] })
  let cookie = ''
  const call = async (path: string, value?: unknown, credential?: string) => {
    const response = await f.app.request(path, {
      method: value === undefined ? 'GET' : 'POST', headers: {
        cookie, 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json',
        ...(credential ? { 'X-DataBridge-Test-Credential': credential } : {}),
      }, body: value === undefined ? undefined : JSON.stringify(value),
    })
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return { status: response.status, body: await response.json() }
  }
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'diagnostics', code: 'diagnostics', path: '/open/diagnostics', mode: 'MANUAL',
      auth: 'EXTERNAL', accessPolicy: { enabled: false }, authConnectionId: identityConnection(f, definition), enabled: true, fields: [{ name: 'name', type: 'string' }] })
    f.apis.createRow(DEFAULT_TENANT, api.id, { name: 'business data' })
    await t.test('open errors stay generic and details require an admin session', async () => {
      const response = await f.app.request('/open/diagnostics', { headers: { 'X-Access-Token': 'private-user-token' } })
      const result = await response.json()
      assert.equal(response.status, 502)
      assert.equal(result.externalAuthTrace, undefined)
      assert.doesNotMatch(JSON.stringify(result), /upstream failure details|private-user-token/)
      const list = logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {})
      assert.equal(list.items[0].hasExternalAuth, true)
      assert.equal(list.items[0].requestId, result.request_id)
      assert.doesNotMatch(JSON.stringify(list), /upstream failure details|private-user-token/)
      assert.equal((await call(`/admin/logs/${list.items[0].id}/external-auth`)).status, 401)
      assert.equal((await call('/admin/external-auth/test', { externalAuth: definition }, 'private-user-token')).status, 401)
      await f.auth.bootstrap()
      assert.equal((await call('/auth/login', { username: 'admin', password: 'test-admin-password' })).status, 200)
      const detail = await call(`/admin/logs/${list.items[0].id}/external-auth`)
      assert.equal(detail.status, 200)
      assert.equal(detail.body.response.status, 500)
      assert.match(detail.body.response.body, /upstream failure details/)
      assert.equal(detail.body.redacted, true)
      assert.equal(detail.body.detailsHidden, undefined)
      // Secrets are redacted wherever they are, the token sent and the one returned; the rest keeps its values.
      assert.equal(new URL(detail.body.request.url).searchParams.get('userToken'), '[REDACTED]')
      assert.equal(JSON.parse(detail.body.response.body).token, '[REDACTED]')
      assert.equal(JSON.parse(detail.body.response.body).msg, 'upstream failure details')
      const combined = await call(`/admin/logs/${list.items[0].id}/details`)
      assert.equal(combined.status, 200)
      assert.equal(combined.body.request.status, 502)
      assert.equal(combined.body.request.method, 'GET')
      assert.equal(combined.body.externalAuth.response.status, 500)
      assert.equal(JSON.parse(combined.body.request.headers)['x-access-token'], '[REDACTED]')
      assert.match(combined.body.externalAuth.response.body, /upstream failure details/)
      const stored = JSON.stringify(storedDetails(f.db, 'request_auth_log')) +
        JSON.stringify(storedDetails(f.db, 'request_detail_log'))
      assert.doesNotMatch(stored, /private-user-token|private-rotated-token/)
    })
    await t.test('numeric credentials do not mask matching digits or numeric fields in persisted identity details', async () => {
      responseStatus = 200
      responseBody = '{"code":200,"data":{"state":"A","id":9007199254740993,"amount":1.10,"phone":"13800138000","tokenCount":1,"token":"1"}}'
      const response = await f.app.request('/open/diagnostics', { headers: { 'X-Access-Token': '1' } })
      assert.equal(response.status, 200)
      const detail = await call(`/admin/logs/${logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items[0].id}/details`)
      assert.equal(detail.status, 200)
      const trace = detail.body.externalAuth
      assert.equal(trace.redacted, true)
      assert.equal(new URL(trace.request.url).searchParams.get('userToken'), '[REDACTED]')
      // A credential this short is masked where it stands (header, parameter, token fields), not as a substring, so
      // the digit "1" elsewhere in the response is untouched.
      for (const literal of ['9007199254740993', '1.10', '13800138000', '"state": "A"', '"token": "[REDACTED]"']) {
        assert.ok(trace.response.body.includes(literal), literal)
      }
      assert.deepEqual(trace.checks.map((check: { actual: unknown }) => check.actual), [200, 'A'])
      assert.equal(JSON.parse(detail.body.request.headers)['x-access-token'], '[REDACTED]')
      responseStatus = 500
      responseBody = '{"msg":"upstream failure details","token":"private-rotated-token"}'
    })
    await t.test('standalone tests show failures and condition results without requiring SQL', async () => {
      const result = await call('/admin/external-auth/test', { externalAuth: definition }, 'private-user-token')
      assert.equal(result.status, 502)
      assert.equal(result.body.externalAuthTrace.response.status, 500)
      assert.equal(result.body.externalAuthTrace.redacted, true)
      assert.doesNotMatch(JSON.stringify(result.body), /private-user-token|private-rotated-token/)
      responseStatus = 200
      responseBody = '{"code":200,"data":{"state":"D"}}'
      const rejected = await call('/admin/external-auth/test', { externalAuth: definition }, 'private-user-token')
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.externalAuthTrace.checks[1].matched, false)
      assert.equal((await call('/auth/session')).body.username, 'admin')
      responseBody = '{"code":200,"data":{"state":"A"}}'
      const verified = await call('/admin/external-auth/test', { externalAuth: definition }, 'private-user-token')
      assert.equal(verified.status, 200)
      assert.equal(verified.body.externalAuthTrace.ok, true)
      const before = calls
      const missing = await call('/admin/external-auth/test', { externalAuth: definition })
      assert.equal(missing.status, 400)
      assert.equal(missing.body.externalAuthTrace.request, null)
      assert.equal(calls, before)
    })
    await t.test('SQL tests retain traces on success and validation or query errors', async () => {
      const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: '127.0.0.1', port: 1, database: 'unused', username: 'unused', password: 'unused' })
      const draft = { ...api, mode: 'REALTIME', datasourceId: source.id, sql: 'SELECT 1 AS id', fields: [] }
      const query = t.mock.method(f.apis, 'realtime', async () => [{ id: 1 }])
      let result = await call('/admin/apis/test', { api: draft }, 'private-user-token')
      assert.equal(result.status, 200)
      assert.equal(result.body.externalAuthTrace.ok, true)
      assert.deepEqual(result.body.rows, [{ id: 1 }])
      query.mock.mockImplementation(async () => { throw new HttpError(422, 'SQL query failed') })
      result = await call('/admin/apis/test', { api: draft }, 'private-user-token')
      assert.equal(result.status, 422)
      assert.equal(result.body.externalAuthTrace.ok, true)
      responseStatus = 500
      result = await call('/admin/apis/test', { api: draft }, 'private-user-token')
      assert.equal(result.status, 502)
      assert.equal(result.body.externalAuthTrace.response.status, 500)
      query.mock.restore()
    })
    await t.test('stored details share the parent log retention policy', async () => {
      f.db.prepare('UPDATE request_log SET at = ?').run('2000-01-01T00:00:00.000Z')
      await new LogMaintenance(f.db, (s => (s.ensure({ logRetentionDays: 30, auditRetentionDays: 365 } as never), s))(new LogSettings(f.db))).cleanup('MANUAL')
      assert.equal(f.db.prepare('SELECT count(*) AS count FROM request_auth_log').get()!.count, 0)
    })
  } finally {
    await f.close()
    await upstream.close()
  }
})

test('diagnostics cover custom credential locations and retain exact numeric response text', async t => {
  let received: Request | undefined
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    received = new Request(url, options)
    return new Response('{"active":true,"counter":9007199254740993,"ticket":"private-rotated-ticket"}', {
      headers: { 'Content-Type': 'application/json' },
    })
  })
  const verifier = new ExternalAuth(1)
  for (const tokenLocation of ['header', 'json', 'form']) {
    const settings = validateExternalAuth(authConfig('https://identity.example.com/verify', {
      tokenLocation, tokenName: 'ticket', body: { password: 'private-config-password', audience: 'orders' }, bindings: [],
    }))
    let trace: ExternalAuthTrace | undefined
    await verifier.verify(settings, 'private-user-ticket', value => { trace = value })
    assert.equal(received!.headers.get('ticket'), tokenLocation === 'header' ? 'private-user-ticket' : null)
    assert.match(trace!.response!.body!, /9007199254740993/)
    assert.doesNotMatch(JSON.stringify(trace), /private-user-ticket|private-rotated-ticket|private-config-password/)
    assert.match(trace!.request!.body!, /orders/)
  }
})

test('response preview failures preserve HTTP-only success and known rejections', async t => {
  let responseStatus = 200
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('preview stream failed')) },
  }), { status: responseStatus }))
  const verifier = new ExternalAuth(1)
  const settings = validateExternalAuth(authConfig('https://identity.example.com/verify', { successPath: '', bindings: [] }))
  let trace: ExternalAuthTrace | undefined
  const verify = () => verifier.verify(settings, 'private-user-token', value => { trace = value })
  assert.deepEqual(await verify(), {})
  assert.equal(trace!.ok, true)
  assert.match(trace!.detail!, /preview stream failed/)
  responseStatus = 401
  await assert.rejects(verify(), status(401))
  assert.equal(trace!.response!.status, 401)
  responseStatus = 200
  await assert.rejects(verifier.verify({ ...settings, successPath: 'active' }, 'private-user-token', value => { trace = value }), status(502))
  assert.equal(trace!.ok, false)
  assert.match(trace!.detail!, /preview stream failed/)
})

test('query credentials and dynamic headers match a timestamped nested digest protocol', async t => {
  const received: { method: string; headers: Record<string, string>; url: URL; body: string }[] = []
  const transport = t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    const request = new Request(url, options)
    received.push({ method: request.method, headers: Object.fromEntries(request.headers), url: new URL(request.url), body: await request.text() })
    return new Response('{"code":200,"data":{"accountCode":"00123","name":"Test User","userId":"9007199254740993"}}', {
      headers: { 'Content-Type': 'application/json' },
    })
  })
  const verifier = new ExternalAuth(20)
  let now = 1791500000123
  const clock = t.mock.method(Date, 'now', () => now)
  const settings = validateExternalAuth(authConfig('https://identity.example.com/verify?audience=data&access_token=stale&access_token=duplicate', {
    method: 'GET', tokenLocation: 'query', tokenName: 'access_token',
    headers: { 'X-Client-Id': 'example-client', 'X-Region': 'example-region', 'X-Call-Time': 'stale' },
    dynamicHeaders: { ...signingHeaders,
      'X-Time-Seconds': { type: 'timestamp', unit: 'seconds' },
      'X-Empty-Digest': { type: 'digest', algorithm: 'md5', parts: [{ type: 'literal', value: '' }] },
      'X-SHA256': { type: 'digest', algorithm: 'sha256', encoding: 'base64', parts: [{ type: 'literal', value: 'abc' }] },
      'X-SHA512': { type: 'digest', algorithm: 'sha512', parts: [{ type: 'literal', value: 'abc' }] },
    },
    successPath: 'code', successValue: 200, bindings: [
      { name: '_auth_account', path: 'data.accountCode', type: 'string' },
      { name: '_auth_name', path: 'data.name', type: 'string' },
      { name: '_auth_user_id', path: 'data.userId', type: 'string' },
    ],
  }))
  try {
    const identity = await verifier.verify(settings, 'a+b/c=&admin=true')
    assert.deepEqual(identity, { _auth_account: '00123', _auth_name: 'Test User', _auth_user_id: '9007199254740993' })
    const request = received.at(-1)!
    assert.equal(request.method, 'GET')
    assert.deepEqual(request.url.searchParams.getAll('access_token'), ['a+b/c=&admin=true'])
    assert.equal(request.url.searchParams.get('admin'), null)
    assert.equal(request.url.searchParams.get('audience'), 'data')
    assert.equal(request.headers['x-access-token'], undefined)
    assert.equal(request.headers['x-client-id'], 'example-client')
    assert.equal(request.headers['x-region'], 'example-region')
    assert.equal(request.headers['x-call-time'], '1791500000123')
    assert.equal(request.headers['x-time-seconds'], '1791500000')
    // Golden values from Python hashlib verify UTF-8, whitespace, lowercase hex and nesting.
    assert.equal(request.headers['x-digest'], 'ca1124a3f9884fb737b92e8b6567860f')
    assert.equal(request.headers['x-empty-digest'], 'd41d8cd98f00b204e9800998ecf8427e')
    assert.equal(request.headers['x-sha256'], 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=')
    assert.equal(request.headers['x-sha512'], createHash('sha512').update('abc').digest('hex'))
    assert.equal(request.body, '')
    now += 1000
    await verifier.verify(settings, 'second-token')
    const next = received.at(-1)!
    assert.equal(next.headers['x-call-time'], '1791500001123')
    assert.notEqual(next.headers['x-digest'], request.headers['x-digest'])
    assert.equal(next.headers['x-digest'], createHash('md5').update('example-client9661077a7ef7e5c92f3400f631503c691791500001123').digest('hex'))
    await verifier.verify(validateExternalAuth({ ...settings, method: 'POST', body: { audience: 'data' } } as unknown as JsonObject), 'third-token')
    assert.equal(received.at(-1)!.url.searchParams.get('access_token'), 'third-token')
    assert.deepEqual(JSON.parse(received.at(-1)!.body), { audience: 'data' })
  } finally {
    clock.mock.restore()
    transport.mock.restore()
  }
})

test('external verification checks every success condition before data access', async t => {
  let result: unknown = { code: 200, data: { state: 'A', enabled: true, subject: '00123' } }
  let responseStatus = 200
  t.mock.method(globalThis, 'fetch', async () => new Response(result === undefined ? null : JSON.stringify(result), { status: responseStatus }))
  const verifier = new ExternalAuth(20)
  const settings = validateExternalAuth(authConfig('https://identity.example.com/verify', {
    successPath: 'code', successValue: 200, successConditions: [
      { path: 'data.state', value: 'A' }, { path: 'data.enabled', value: true },
    ], bindings: [{ name: '_auth_subject', path: 'data.subject', type: 'string' }],
  }))
  await t.test('HTTP status and every response condition must match', async () => {
    assert.deepEqual(await verifier.verify(settings, 'test-token'), { _auth_subject: '00123' })
    for (const [code, state, enabled] of [[200, 'D', true], [200, 'A', false], [500, 'A', true], ['200', 'A', true]]) {
      result = { code, data: { state, enabled, subject: '00123' } }
      await assert.rejects(verifier.verify(settings, 'test-token'), status(401))
    }
    result = { code: 200, data: { state: 'A', enabled: true, subject: '00123' } }
    responseStatus = 201
    await assert.rejects(verifier.verify(settings, 'test-token'), status(502))
    responseStatus = 200
  })
  await t.test('missing fields fail closed and matching strings are case sensitive', async () => {
    result = { code: 200, data: { enabled: true, subject: '00123' } }
    await assert.rejects(verifier.verify(settings, 'test-token'), status(502))
    for (const state of ['a', null, true, 0]) {
      result = { code: 200, data: { state, enabled: true, subject: '00123' } }
      await assert.rejects(verifier.verify(settings, 'test-token'), status(401))
    }
  })
  await t.test('additional conditions work without a primary condition or SQL mappings', async () => {
    const additionalOnly = validateExternalAuth(authConfig(settings.url, {
      successPath: '', successConditions: [{ path: 'data.state', value: 'A' }], bindings: [],
    }))
    result = { data: { state: 'D' } }
    await assert.rejects(verifier.verify(additionalOnly, 'test-token'), status(401))
    result = { data: { state: 'A' } }
    assert.deepEqual(await verifier.verify(additionalOnly, 'test-token'), {})
    result = undefined
    responseStatus = 204
    await assert.rejects(verifier.verify({ ...additionalOnly, successStatus: 204 }, 'test-token'), status(502))
    assert.deepEqual(await verifier.verify({ ...additionalOnly, successStatus: 204, successConditions: [] }, 'test-token'), {})
    responseStatus = 200
  })
  await t.test('nested paths, arrays and scalar comparisons retain exact values', async () => {
    const scalarConditions = validateExternalAuth(authConfig(settings.url, { successPath: '', bindings: [], successConditions: [
      { path: 'groups.0.active', value: false }, { path: 'optional', value: null }, { path: 'code', value: 0 },
    ] }))
    result = { groups: [{ active: false }], optional: null, code: 0 }
    assert.deepEqual(await verifier.verify(scalarConditions, 'test-token'), {})
    result = { groups: [{ active: false }], optional: null, code: '0' }
    await assert.rejects(verifier.verify(scalarConditions, 'test-token'), status(401))
    result = { groups: [{ active: false }], code: 0 }
    await assert.rejects(verifier.verify(scalarConditions, 'test-token'), status(502))
    const inherited = validateExternalAuth(authConfig(settings.url, { successPath: '', bindings: [],
      successConditions: [{ path: 'toString', value: 'allowed' }] }))
    await assert.rejects(verifier.verify(inherited, 'test-token'), status(502))
  })
  await t.test('saved configurations without additional conditions retain their existing behavior', async () => {
    const legacy = { ...settings }
    delete (legacy as Partial<ExternalAuthConfig>).successConditions
    result = { code: 200, data: { state: 'D', subject: '00123' } }
    assert.deepEqual(await verifier.verify(legacy, 'test-token'), { _auth_subject: '00123' })
  })
  await t.test('invalid state never reaches the business query and valid fields become trusted parameters', async () => {
    const f = fixture()
    let queries = 0
    t.mock.method(f.apis, 'query', async (...args: Parameters<Apis['query']>) => {
      queries++
      assert.deepEqual(args[2], { _auth_subject: '00123' })
      return [{ item: 'business data' }]
    })
    try {
      const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: '127.0.0.1', port: 1, database: 'unused', username: 'unused', password: 'unused' })
      f.apis.save(DEFAULT_TENANT, undefined, {
        name: 'state-check', code: 'state_check', path: '/open/state-check', auth: 'EXTERNAL', accessPolicy: { enabled: false }, mode: 'REALTIME', enabled: true,
        sql: 'SELECT :_auth_subject AS subject', datasourceId: source.id, authConnectionId: identityConnection(f, settings as unknown as JsonObject),
      })
      const call = () => f.app.request('/open/state-check', { headers: { 'X-Access-Token': 'test-token' } })
      for (const data of [{ state: 'D', enabled: true }, { state: 'A', enabled: false }, { enabled: true }]) {
        result = { code: 200, data: { ...data, subject: '00123' } }
        const response = await call()
        assert.ok(response.status === 401 || response.status === 502)
        assert.equal((await response.json()).data, undefined)
        assert.equal(queries, 0)
      }
      result = { code: 200, data: { state: 'A', enabled: true, subject: '00123' } }
      const response = await call()
      assert.equal(response.status, 200)
      assert.deepEqual((await response.json()).data, [{ item: 'business data' }])
      assert.equal(queries, 1)
    } finally {
      await f.close()
    }
  })
})

test('external verification supports configurable requests and typed response mappings', async t => {
  const received: { method?: string; headers: IncomingMessage['headers']; body: string }[] = []
  let result = '{"code":0,"data":{"user":{"id":"00123"},"tenant":{"id":9007199254740993},"enabled":false,"groups":[{"id":"g1"}]}}'
  let responseStatus = 200
  const upstream = await provider((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      received.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(responseStatus, { 'Content-Type': 'application/json' })
      res.end(result)
    })
  })
  const verifier = new ExternalAuth(20)
  const base = authConfig(upstream.url, {
    inputHeader: 'Authorization', inputPrefix: 'Bearer ', tokenName: 'X-Identity', tokenPrefix: 'Key ',
    headers: { 'X-Client-Id': 'client-a', 'X-Identity': 'must-be-overwritten' },
    successPath: 'code', successValue: 0,
    bindings: [
      { name: '_auth_subject', path: 'data.user.id', type: 'string' },
      { name: '_auth_tenant', path: 'data.tenant.id', type: 'integer' },
      { name: '_auth_enabled', path: 'data.enabled', type: 'boolean' },
      { name: '_auth_group', path: 'data.groups.0.id', type: 'string' },
    ],
  })
  try {
    await t.test('GET uses configured headers and prefixes; mapped identifiers retain precision', async () => {
      const settings = validateExternalAuth({ ...base, method: 'GET' })
      const identity = await verifier.verify(settings, 'Bearer a+b/c=')
      assert.equal(identity._auth_subject, '00123')
      assert.equal(stringify(identity._auth_tenant), '9007199254740993')
      assert.equal(identity._auth_enabled, false)
      assert.equal(identity._auth_group, 'g1')
      assert.equal(received.at(-1)!.method, 'GET')
      assert.equal(received.at(-1)!.headers['x-identity'], 'Key a+b/c=')
      assert.equal(received.at(-1)!.headers['x-client-id'], 'client-a')
      assert.equal(received.at(-1)!.headers.authorization, undefined)
      assert.equal(received.at(-1)!.body, '')
      await assert.rejects(verifier.verify(settings, 'a+b/c='), status(401))
      const legacy = { ...settings }
      delete (legacy as Partial<ExternalAuthConfig>).dynamicHeaders
      assert.equal((await verifier.verify(legacy, 'Bearer legacy-token'))._auth_subject, '00123')
    })
    await t.test('POST JSON forwards configured fields and binds the actual credential last', async () => {
      const settings = validateExternalAuth({ ...base, method: 'POST', tokenLocation: 'json', tokenName: 'token', tokenPrefix: '',
        body: { token: 'must-be-overwritten', audience: 'orders', context: { locale: 'en' } } })
      await verifier.verify(settings, 'Bearer a+b/c=')
      assert.deepEqual(JSON.parse(received.at(-1)!.body), { token: 'a+b/c=', audience: 'orders', context: { locale: 'en' } })
      assert.match(String(received.at(-1)!.headers['content-type']), /application\/json/)
    })
    await t.test('POST form correctly encodes credentials and preserves static numeric precision', async () => {
      const settings = validateExternalAuth({ ...base, method: 'POST', tokenLocation: 'form', tokenName: 'access_token', tokenPrefix: '',
        body: parse('{"audience":"orders","counter":9007199254740993,"enabled":false}') })
      await verifier.verify(settings, 'Bearer a+b/c=')
      const fields = new URLSearchParams(received.at(-1)!.body)
      assert.equal(fields.get('access_token'), 'a+b/c=')
      assert.equal(fields.get('counter'), '9007199254740993')
      assert.equal(fields.get('enabled'), 'false')
      assert.match(String(received.at(-1)!.headers['content-type']), /application\/x-www-form-urlencoded/)
    })
    await t.test('success predicates use explicit values and missing fields fail closed', async () => {
      const settings = validateExternalAuth(base)
      result = '{"code":"0"}'
      await assert.rejects(verifier.verify(settings, 'Bearer token'), status(401))
      result = '{"other":0}'
      await assert.rejects(verifier.verify(settings, 'Bearer token'), status(502))
      result = '{"code":0,"data":{"user":{"id":"00123"}}}'
      await assert.rejects(verifier.verify(settings, 'Bearer token'), status(502))
      result = '{"status":"ok","principal":{"id":"A01"}}'
      const alternative = validateExternalAuth({ ...base, successPath: 'status', successValue: 'ok',
        bindings: [{ name: '_auth_account', path: 'principal.id', type: 'string' }] })
      assert.deepEqual(await verifier.verify(alternative, 'Bearer token'), { _auth_account: 'A01' })
      const inherited = validateExternalAuth({ ...base, successPath: 'toString', bindings: [] })
      await assert.rejects(verifier.verify(inherited, 'Bearer token'), status(502))
    })
    await t.test('HTTP-only verification supports empty responses and explicit success status', async () => {
      responseStatus = 204
      result = ''
      const settings = validateExternalAuth({ ...base, successStatus: 204, successPath: '', bindings: [] })
      assert.deepEqual(await verifier.verify(settings, 'Bearer token'), {})
      responseStatus = 200
      await assert.rejects(verifier.verify(settings, 'Bearer token'), status(502))
    })
  } finally {
    await upstream.close()
  }
})

test('external verification rejects invalid request and mapping configurations before saving', () => {
  const base = authConfig('https://identity.example.com/verify')
  const invalid: JsonObject[] = [
    { url: 'file:///private' }, { url: 'https://user:pass@example.com/verify' },
    { method: 'GET', tokenLocation: 'json' }, { method: 'GET', body: { audience: 'data' } },
    { inputHeader: 'Bad\r\nHeader' }, { tokenName: 'Host' }, { headers: { 'Content-Length': '1000' } },
    { headers: { 'X-Key': 'one', 'x-key': 'two' } }, { inputPrefix: '\n' },
    { tokenLocation: 'form', body: { nested: {} } }, { successValue: {} }, { successPath: 'data..status' },
    { successStatus: 302 }, { timeoutSeconds: 31 },
    { successConditions: [{ path: 'data..state', value: 'A' }] },
    { successConditions: [{ path: 'data.state' }] },
    { successConditions: [{ path: 'data.state', value: {} }] },
    { successConditions: [{ path: 'data.state', value: [] }] },
    { successConditions: [{ path: 'active', value: true }] },
    { successConditions: [{ path: 'data.state', value: 'A' }, { path: 'data.state', value: 'D' }] },
    { successConditions: Array.from({ length: 21 }, (_, i) => ({ path: `data.flag${i}`, value: true })) },
    { dynamicHeaders: { Host: { type: 'timestamp' } } },
    { dynamicHeaders: { 'X-Time': { type: 'timestamp' }, 'x-time': { type: 'timestamp' } } },
    { dynamicHeaders: { 'X-Access-Token': { type: 'timestamp' } } },
    { dynamicHeaders: { 'X-Time': { type: 'timestamp', unit: 'minutes' } } },
    { dynamicHeaders: { 'X-Time': { type: 'script', value: 'Date.now()' } } },
    { dynamicHeaders: { 'X-Time': { type: 'literal', value: 'bad\r\nheader' } } },
    { dynamicHeaders: { 'X-Time': { type: 'literal', value: 123 } } },
    { dynamicHeaders: { 'X-Time': { type: 'literal', value: 'x'.repeat(4097) } } },
    { dynamicHeaders: { 'X-Digest': { type: 'digest', algorithm: 'sha1', parts: [{ type: 'literal', value: 'secret' }] } } },
    { dynamicHeaders: { 'X-Digest': { type: 'digest', algorithm: 'md5', encoding: 'binary', parts: [{ type: 'literal', value: 'secret' }] } } },
    { dynamicHeaders: { 'X-Digest': { type: 'digest', algorithm: 'md5', parts: [] } } },
    { bindings: [{ name: 'subject', path: 'sub', type: 'string' }] },
    { bindings: [{ name: '_auth_subject', path: 'sub', type: 'invalid' }] },
    { bindings: [{ name: '_auth_subject', path: 'sub', type: 'string' }, { name: '_auth_subject', path: 'id', type: 'string' }] },
  ]
  let deep: JsonObject = { type: 'literal', value: 'secret' }
  for (let i = 0; i < 8; i++) deep = { type: 'digest', algorithm: 'md5', parts: [deep] }
  invalid.push({ dynamicHeaders: { 'X-Deep': deep } })
  invalid.push({ dynamicHeaders: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-${i}`, { type: 'timestamp' }])) })
  invalid.push({ dynamicHeaders: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`X-${i}`, {
    type: 'digest', algorithm: 'md5', parts: Array.from({ length: 20 }, () => ({ type: 'literal', value: 'x' })),
  }])) })
  for (const changes of invalid) assert.throws(() => validateExternalAuth({ ...base, ...changes }), status(400))
})

test('external verification trusts only a valid active response and never follows redirects', async t => {
  let calls = 0
  let mode = 'valid'
  let upstreamBody: unknown = { active: true, subject: '00123' }
  const received: { method?: string; token?: string; cookie?: string }[] = []
  const upstream = await provider((req, res) => {
    calls++
    received.push({ method: req.method, token: req.headers['x-access-token'] as string, cookie: req.headers.cookie })
    if (mode === 'redirect') { res.writeHead(302, { Location: '/other' }); res.end(); return }
    if (mode === 'unauthorized') { res.writeHead(401); res.end('secret upstream message'); return }
    if (mode === 'forbidden') { res.writeHead(403); res.end(); return }
    if (mode === 'error') { res.writeHead(500); res.end('secret upstream message'); return }
    if (mode === 'slow') return
    if (mode === 'invalid-json') { res.end('secret upstream message'); return }
    if (mode === 'oversized') { res.end('x'.repeat(70_000)); return }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(upstreamBody))
  })
  const f = fixture()
  const verifier = new ExternalAuth(1)
  const settings = validateExternalAuth(authConfig(upstream.url, { timeoutSeconds: 1 }))
  const verify = (token: string | undefined) => verifier.verify(settings, token)
  try {
    await t.test('verified subject identifiers keep leading zeros; only the token is forwarded', async () => {
      assert.deepEqual(await verify('test-token'), { _auth_subject: '00123' })
      assert.deepEqual(received[0], { method: 'POST', token: 'test-token', cookie: undefined })
    })
    await t.test('missing and duplicate credentials fail before contacting the provider', async () => {
      const before = calls
      for (const value of [undefined, '', 'one,two', 'has space', 'x'.repeat(4097)]) {
        await assert.rejects(verify(value), status(401))
      }
      assert.equal(calls, before)
    })
    await t.test('malformed or incomplete success cannot become an identity', async () => {
      for (const value of [null, [], {}, { active: true },
        { active: true, subject: [] }, { active: true, subject: '' },
        { active: true, subject: {} }, { active: true, subject: '   ' }]) {
        upstreamBody = value
        await assert.rejects(verify('test-token'), status(502))
      }
      upstreamBody = { active: false, subject: '00123' }
      await assert.rejects(verify('test-token'), status(401))
      upstreamBody = { active: 'true', subject: '00123' }
      await assert.rejects(verify('test-token'), status(401))
    })
    await t.test('rejection, server failure and malformed bodies stay closed without exposing details', async () => {
      for (const [next, expected] of [['unauthorized', 401], ['forbidden', 401], ['error', 502],
        ['invalid-json', 502], ['oversized', 502]] as const) {
        mode = next
        await assert.rejects(verify('test-token'), error => {
          assert.ok(status(expected)(error))
          assert.doesNotMatch(String(error), /secret upstream|test-token/)
          return true
        })
      }
    })
    await t.test('redirects cannot forward credentials to another endpoint', async () => {
      mode = 'redirect'
      const before = calls
      await assert.rejects(verify('test-token'), status(502))
      assert.equal(calls, before + 1)
    })
    await t.test('timeouts and concurrent verification limits do not fall back to anonymous access', async () => {
      mode = 'slow'
      const pending = assert.rejects(verify('test-token'), status(504))
      await assert.rejects(verify('second-token'), status(503))
      await pending
      mode = 'valid'
      upstreamBody = { active: true, subject: '00123' }
      assert.deepEqual(await verify('test-token'), { _auth_subject: '00123' })
    })
    await t.test('every call is revalidated so revocation takes effect on the next request', async () => {
      upstreamBody = { active: false }
      await assert.rejects(verify('test-token'), status(401))
    })
  } finally {
    await f.close()
    await upstream.close()
  }
})

test('identity-scoped APIs validate configuration and reject missing identity without querying data', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: '127.0.0.1', port: 1, database: 'unused', username: 'unused', password: 'unused' })
    const base: JsonObject = {
      name: 'scoped', code: 'scoped', path: '/open/scoped', mode: 'REALTIME', auth: 'EXTERNAL', accessPolicy: { enabled: false },
      datasourceId: source.id, sql: 'SELECT :_auth_subject AS subject', enabled: true,
      authConnectionId: identityConnection(f, authConfig('http://127.0.0.1:1/verify', { headers: { 'X-Service-Key': 'private-service-key' }, dynamicHeaders: signingHeaders })),
    }
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, params: [{ name: 'subject', type: 'string' }],
      sql: "SELECT :_auth_subject AS subject, ':subject' AS literal -- :subject" }), /subject 没有在 SQL 中使用/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, params: [{ name: '_auth_subject', type: 'string' }] }), /不能声明/)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...base, authConnectionId: null }), /请选择身份服务连接/)
    const api = f.apis.save(DEFAULT_TENANT, undefined, base)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).auth, 'EXTERNAL')
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).externalAuth!.headers['x-service-key'], 'private-service-key')
    assert.ok(stringify(f.apis.get(DEFAULT_TENANT, api.id).externalAuth).includes('päss secret '))
    const stored = f.db.prepare('SELECT c.config AS external_auth FROM connection c JOIN api a ON a.auth_connection_id = c.id WHERE a.id = ?').get(api.id) as { external_auth: string }
    assert.doesNotMatch(stored.external_auth, /private-service-key|verify|_auth_subject/)
    assert.ok(!stored.external_auth.includes('päss secret '))
    const edited = f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: api.version })
    assert.equal(edited.externalAuth!.bindings[0].name, '_auth_subject')
    assert.throws(() => f.apis.save(DEFAULT_TENANT, api.id, { ...base, version: api.version }), status(409))
    await assert.rejects(f.apis.query(api, {}), status(403))
    await assert.rejects(f.apis.queryPage(api, {}, 1, 10), status(403))
    assert.equal((await f.app.request('/open/scoped')).status, 401)
    assert.equal((await f.app.request('/open/scoped?X-Access-Token=fake&subject=someone')).status, 401)
    assert.equal((await f.app.request('/open/scoped', { headers: { 'X-Access-Token': 'test-token' } })).status, 502)
    const key = f.auth.createKey(DEFAULT_TENANT, { name: 'legacy-client', apiIds: [] })
    assert.equal((await f.app.request('/open/scoped', { headers: { 'X-API-Key': key.key } })).status, 401)
    const old = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'legacy', code: 'legacy', path: '/open/legacy', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
      fields: [{ name: 'name', type: 'string' }],
    })
    f.apis.createRow(DEFAULT_TENANT, old.id, { name: 'public row' })
    assert.equal((await f.app.request('/open/legacy')).status, 200)
    f.apis.save(DEFAULT_TENANT, old.id, { ...old, auth: 'API_KEY' } as unknown as JsonObject)
    f.auth.updateKey(DEFAULT_TENANT, key.id, { name: key.name, version: key.version, apiIds: [old.id] })
    assert.equal((await f.app.request('/open/legacy')).status, 401)
    assert.equal((await f.app.request('/open/legacy', { headers: { 'X-API-Key': key.key } })).status, 200)
    f.db.prepare('UPDATE api SET auth = ? WHERE id = ?').run('UNSUPPORTED', old.id)
    assert.equal((await f.app.request('/open/legacy')).status, 503)
    f.db.prepare('UPDATE api SET auth_connection_id = NULL WHERE id = ?').run(api.id)
    assert.equal((await f.app.request('/open/scoped', { headers: { 'X-Access-Token': 'test-token' } })).status, 503)
  } finally {
    await f.close()
  }
})

test('UAP GET query credentials and signed headers gate SQL by active staffCode',
  { skip: !process.env.TEST_PG_URL && 'set TEST_PG_URL to run integration tests' }, async t => {
    const staffNbr = 'test-uap-client'
    const password = 'test-uap-password'
    const token = 'test-uap-user-token'
    let result: JsonObject = { code: 200, data: { state: 'A', staffCode: '00103741' } }
    let received: { method: string | undefined; url: URL; headers: IncomingMessage['headers'] } | undefined
    const upstream = await provider((req, res) => {
      received = { method: req.method, url: new URL(req.url!, 'http://localhost'), headers: req.headers }
      const callTime = String(req.headers.authcalltime)
      const passwordDigest = createHash('md5').update(password).digest('hex')
      const digest = createHash('md5').update(staffNbr + passwordDigest + callTime).digest('hex')
      const valid = req.method === 'GET' && received.url.searchParams.get('userToken') === token
        && req.headers.authstaffnbr === staffNbr && req.headers.authloginarea === 'sz.js.cn'
        && /^\d{13}$/.test(callTime) && req.headers.authdigest === digest
      res.writeHead(valid ? 200 : 400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(valid ? result : { code: 400, msg: 'Invalid query credential or signature' }))
    })
    const f = fixture()
    let cookie = ''
    async function adminCall(path: string, body: unknown, credential = token) {
      const response = await f.app.request(path, { method: 'POST', headers: {
        cookie, 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json',
        'X-DataBridge-Test-Credential': credential,
      }, body: JSON.stringify(body) })
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return { status: response.status, body: await response.json() }
    }
    try {
      const url = new URL(process.env.TEST_PG_URL!)
      const source = f.sources.save(DEFAULT_TENANT, undefined, {
        name: 'uap-test', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
        username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) || 'unused',
      })
      const externalAuth = authConfig(upstream.url, {
        method: 'GET', inputHeader: 'usertoekn', inputPrefix: '', tokenLocation: 'query', tokenName: 'userToken', tokenPrefix: '',
        headers: { authstaffnbr: staffNbr, authloginarea: 'sz.js.cn' },
        dynamicHeaders: {
          authcalltime: { type: 'timestamp', unit: 'milliseconds' },
          authdigest: { type: 'digest', algorithm: 'md5', encoding: 'hex', parts: [
            { type: 'literal', value: staffNbr },
            { type: 'digest', algorithm: 'md5', encoding: 'hex', parts: [{ type: 'literal', value: password }] },
            { type: 'timestamp', unit: 'milliseconds' },
          ] },
        },
        successPath: 'code', successValue: 200, successConditions: [{ path: 'data.state', value: 'A' }],
        bindings: [{ name: '_auth_staff_code', path: 'data.staffCode', type: 'string' }], timeoutSeconds: 10,
      })
      const definition: JsonObject = {
        name: 'uap-staff', code: 'uap_staff', path: '/open/uap-staff', mode: 'REALTIME', auth: 'EXTERNAL', accessPolicy: { enabled: false },
        authConnectionId: identityConnection(f, externalAuth), datasourceId: source.id, params: [], enabled: true,
        sql: `WITH staff_info(staff_no, display_name) AS (VALUES ('00103741', 'Test A'), ('00999999', 'Test B'))
          SELECT * FROM staff_info t WHERE t.staff_no = :_auth_staff_code`,
      }
      f.apis.save(DEFAULT_TENANT, undefined, definition)
      const pool = t.mock.method(f.sources, 'pool')
      await f.auth.bootstrap()
      assert.equal((await adminCall('/auth/login', { username: 'admin', password: 'test-admin-password' })).status, 200)

      await t.test('admin POST tests send GET with the exact userToken query name and Python-compatible signature', async () => {
        const verified = await adminCall('/admin/external-auth/test', { externalAuth })
        assert.equal(verified.status, 200)
        assert.equal(verified.body.externalAuthTrace.request.method, 'GET')
        assert.equal(received!.method, 'GET')
        assert.deepEqual([...received!.url.searchParams], [['userToken', token]])
        assert.equal(received!.headers.usertoekn, undefined)
        assert.equal(received!.headers['x-databridge-test-credential'], undefined)
        assert.deepEqual(verified.body.externalAuthTrace.checks.map((check: { path: string; matched: boolean }) =>
          [check.path, check.matched]), [['code', true], ['data.state', true]])
        assert.doesNotMatch(JSON.stringify(verified.body), /test-uap-user-token|test-uap-password/)
        assert.equal(pool.mock.callCount(), 0, 'standalone authentication must not query the data source')

        const typo = await adminCall('/admin/external-auth/test', { externalAuth: { ...externalAuth, tokenName: 'userToekn' } })
        assert.equal(typo.status, 502)
        assert.equal(typo.body.externalAuthTrace.response.status, 400)
        assert.equal(new URL(typo.body.externalAuthTrace.request.url).searchParams.get('userToekn'), '[REDACTED]')
      })
      await t.test('active staffCode filters real SQL in both admin tests and public calls', async () => {
        const preview = await adminCall('/admin/apis/test', { api: definition, params: {} })
        assert.equal(preview.status, 200)
        assert.deepEqual(preview.body.rows, [{ staff_no: '00103741', display_name: 'Test A' }])
        const response = await f.app.request('/open/uap-staff', { headers: { usertoekn: token } })
        assert.equal(response.status, 200)
        assert.deepEqual((await response.json()).data, preview.body.rows)
        assert.equal(pool.mock.callCount(), 2)
        const before = pool.mock.callCount()
        const forged = await f.app.request('/open/uap-staff?_auth_staff_code=00999999', { headers: { usertoekn: token } })
        assert.equal(forged.status, 400)
        assert.equal(pool.mock.callCount(), before)
      })
      await t.test('inactive, missing or incorrectly typed success fields and missing staffCode block SQL', async () => {
        const before = pool.mock.callCount()
        for (const [body, expected] of [
          [{ code: 200, data: { state: 'D', staffCode: '00103741' } }, 401],
          [{ code: 200, data: { staffCode: '00103741' } }, 502],
          [{ code: '200', data: { state: 'A', staffCode: '00103741' } }, 401],
          [{ code: 200, data: { state: 'A' } }, 502],
          [{ code: 200, data: { state: 'A', staffCode: '' } }, 502],
        ] as const) {
          result = body
          const response = await f.app.request('/open/uap-staff', { headers: { usertoekn: token } })
          assert.equal(response.status, expected)
          assert.equal((await response.json()).data, undefined)
          const preview = await adminCall('/admin/apis/test', { api: definition })
          assert.equal(preview.status, expected === 401 ? 400 : expected)
          assert.equal(pool.mock.callCount(), before)
        }
      })
    } finally {
      await f.close()
      await upstream.close()
    }
  })

test('external identity reaches SQL, paging and admin previews without accepting a client-supplied subject',
  { skip: !process.env.TEST_PG_URL && 'set TEST_PG_URL to run integration tests' }, async t => {
    let calls = 0
    let revoked = false
    const injection = "00123' OR '1'='1"
    const upstream = await provider((req, res) => {
      calls++
      const requestUrl = new URL(req.url!, 'http://localhost')
      const token = requestUrl.searchParams.get('access_token') ?? req.headers['x-access-token']
      if (requestUrl.searchParams.has('access_token')) {
        const callTime = String(req.headers['x-call-time'])
        const secretDigest = createHash('md5').update('päss secret ').digest('hex')
        const expected = createHash('md5').update(`example-client${secretDigest}${callTime}`).digest('hex')
        if (req.method !== 'GET' || !/^\d{13}$/.test(callTime) || req.headers['x-digest'] !== expected || req.headers['x-client-id'] !== 'example-client') {
          res.writeHead(401); res.end(); return
        }
      }
      const subject = token === 'alice-token' ? '00123' : token === 'bob-token' ? '00456' : token === 'injection-token' ? injection : undefined
      res.setHeader('Content-Type', 'application/json')
      if (token === 'outage-token') { res.writeHead(500); res.end('private provider details'); return }
      if (revoked || !subject) { res.writeHead(401); res.end(); return }
      res.end(JSON.stringify({ code: 0, data: {
        user: { id: subject }, tenant: { id: token === 'bob-token' ? 't2' : 't1' },
        accountCode: subject, name: token === 'bob-token' ? 'Test B' : 'Test A', userId: '9007199254740993',
      } }))
    })
    const f = fixture()
    let cookie = ''
    async function call(path: string, token?: string, value?: unknown, headers: Record<string, string> = {}) {
      const response = await f.app.request(path, {
        method: value === undefined ? 'GET' : 'POST',
        headers: { 'X-Requested-With': 'DataBridge', cookie,
          ...(value === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token === undefined ? {} : { [path === '/admin/apis/test' ? 'X-DataBridge-Test-Credential' : 'X-Access-Token']: token }), ...headers },
        body: value === undefined ? undefined : JSON.stringify(value),
      })
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return { status: response.status, headers: response.headers, body: await response.json() }
    }
    try {
      const url = new URL(process.env.TEST_PG_URL!)
      const source = f.sources.save(DEFAULT_TENANT, undefined, {
        name: 'identity-test', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
        username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) || 'unused',
      })
      // The business field differs from the reserved parameter and is not returned to the caller.
      // A separate permission relation also allows one subject to see several owners' rows.
      const sql = `WITH orders(id, owner_id, item) AS (
          VALUES (1, 'owner-a', 'A1'), (2, 'owner-a', 'A2'), (3, 'owner-b', 'B1'), (4, 'owner-c', 'C1')
        ), permissions(subject_id, owner_id, tenant_id) AS (
          VALUES ('00123', 'owner-a', 't1'), ('00456', 'owner-b', 't2'), ('00456', 'owner-c', 't2'), ('00123', 'owner-b', 't2')
        )
        SELECT o.id, o.item FROM orders o
        JOIN permissions p ON p.owner_id = o.owner_id
        WHERE p.subject_id = :_auth_subject AND p.tenant_id = :_auth_tenant AND (:item IS NULL OR o.item = :item)
        ORDER BY o.id`
      const settings = authConfig(upstream.url, {
        method: 'GET', tokenLocation: 'query', tokenName: 'access_token',
        headers: { 'X-Client-Id': 'example-client' }, dynamicHeaders: signingHeaders,
        successPath: 'code', successValue: 0, bindings: [
          { name: '_auth_subject', path: 'data.user.id', type: 'string' },
          { name: '_auth_tenant', path: 'data.tenant.id', type: 'string' },
        ],
      })
      const definition: JsonObject = {
        name: 'orders', code: 'orders', path: '/open/orders', mode: 'REALTIME', auth: 'EXTERNAL', accessPolicy: { enabled: false },
        authConnectionId: identityConnection(f, settings), datasourceId: source.id, sql, params: [{ name: 'item', type: 'string' }], enabled: true,
      }
      f.apis.save(DEFAULT_TENANT, undefined, definition)
      f.apis.save(DEFAULT_TENANT, undefined, { ...definition, name: 'orders-post', code: 'orders_post', path: '/open/orders-post', method: 'POST' })
      await t.test('several verified response fields are independently available as SQL parameters', async () => {
        const externalAuth = { ...settings, bindings: [
          { name: '_auth_account', path: 'data.accountCode', type: 'string' },
          { name: '_auth_name', path: 'data.name', type: 'string' },
          { name: '_auth_user_id', path: 'data.userId', type: 'string' },
        ] }
        f.apis.save(DEFAULT_TENANT, undefined, { ...definition, name: 'identity', code: 'identity', path: '/open/identity',
          sql: 'SELECT :_auth_account AS account_code, :_auth_name AS display_name, :_auth_user_id AS user_id', params: [],
          authConnectionId: identityConnection(f, externalAuth, 'identity fields') })
        const identity = await call('/open/identity', 'alice-token')
        assert.equal(identity.status, 200)
        assert.deepEqual(identity.body.data, [{ account_code: '00123', display_name: 'Test A', user_id: '9007199254740993' }])
        assert.equal((await call('/open/identity?_auth_name=Forged', 'alice-token')).status, 400)
        const badSignature = { ...externalAuth, dynamicHeaders: { 'X-Call-Time': { type: 'timestamp' }, 'X-Digest': { type: 'literal', value: 'wrong' } } }
        f.apis.save(DEFAULT_TENANT, undefined, { ...definition, name: 'bad-signature', code: 'bad_signature', path: '/open/bad-signature',
          sql: 'SELECT :_auth_account AS account_code, :_auth_name AS display_name, :_auth_user_id AS user_id', params: [],
          authConnectionId: identityConnection(f, badSignature, 'bad signature') })
        assert.equal((await call('/open/bad-signature', 'alice-token')).status, 401)
      })
      await t.test('different tokens bind different identities, including leading zeros and permission joins', async () => {
        const alice = await call('/open/orders', 'alice-token')
        const bob = await call('/open/orders', 'bob-token')
        assert.equal(alice.status, 200)
        assert.equal(bob.status, 200)
        assert.deepEqual(alice.body.data, [{ id: 1, item: 'A1' }, { id: 2, item: 'A2' }])
        assert.deepEqual(bob.body.data, [{ id: 3, item: 'B1' }, { id: 4, item: 'C1' }])
        assert.match(alice.headers.get('cache-control')!, /no-store/)
        const filtered = await call('/open/orders?item=B1', 'alice-token')
        assert.deepEqual(filtered.body.data, [])
        assert.deepEqual((await call('/open/orders', 'injection-token')).body.data, [])
      })
      await t.test('GET and POST reject attempts to overwrite the trusted placeholder', async () => {
        assert.equal((await call('/open/orders?_auth_subject=00456', 'alice-token')).status, 400)
        assert.equal((await call('/open/orders?_auth_subject=00123&_auth_subject=00456', 'alice-token')).status, 400)
        assert.equal((await call('/open/orders-post', 'alice-token', { _auth_subject: '00456' })).status, 400)
        assert.equal((await call('/open/orders-post', 'alice-token', { _auth_subject: null })).status, 400)
        assert.equal((await call('/open/orders?_auth_tenant=t2', 'alice-token')).status, 400)
        const forged = await call('/open/orders', 'alice-token', undefined, { 'X-Subject-Id': '00456' })
        assert.equal(forged.body.data[0].id, 1)
      })
      await t.test('pagination totals use the same subject and verify only once per request', async () => {
        const before = calls
        const page = await call('/open/orders?page=2&pageSize=1', 'alice-token')
        assert.equal(calls, before + 1)
        assert.deepEqual(page.body.data, [{ id: 2, item: 'A2' }])
        assert.equal(page.body.meta.total, 2)
        assert.equal(page.body.meta.total_pages, 2)
        assert.equal(page.body.meta.has_more, false)
        const post = await call('/open/orders-post', 'bob-token', { page: 1, pageSize: 1 })
        assert.deepEqual(post.body.data, [{ id: 3, item: 'B1' }])
        assert.equal(post.body.meta.total, 2)
        assert.deepEqual((await call('/open/orders?page=3&pageSize=1', 'alice-token')).body.data, [])
      })
      await t.test('missing, revoked and unavailable verification never return business data', async () => {
        assert.equal((await call('/open/orders')).status, 401)
        assert.equal((await call('/open/orders', 'invalid-token')).status, 401)
        const outage = await call('/open/orders', 'outage-token')
        assert.equal(outage.status, 502)
        assert.equal(outage.body.data, undefined)
        revoked = true
        assert.equal((await call('/open/orders', 'alice-token')).status, 401)
        revoked = false
      })
      await t.test('admin SQL previews use the same verifier and bad tokens do not expire the admin session', async () => {
        await f.auth.bootstrap()
        assert.equal((await call('/auth/login', undefined, { username: 'admin', password: 'test-admin-password' })).status, 200)
        const preview = await call('/admin/apis/test', 'alice-token', { api: definition, params: { item: 'A1' } })
        assert.equal(preview.status, 200)
        assert.deepEqual(preview.body.rows, [{ id: 1, item: 'A1' }])
        assert.equal((await call('/admin/apis/test', 'invalid-token', { api: definition })).status, 400)
        assert.equal((await call('/auth/session')).body.username, 'admin')
        assert.equal((await call('/admin/apis/test', 'alice-token', { api: definition, params: { _auth_subject: '00456' } })).status, 400)
        const logs = await call('/admin/logs')
        assert.doesNotMatch(JSON.stringify(logs.body), /alice-token|bob-token|private provider details/)
      })
      await t.test('external verification can gate stored APIs without SQL bindings', async () => {
        const api = f.apis.save(DEFAULT_TENANT, undefined, {
          name: 'shared', code: 'shared', path: '/open/shared', mode: 'MANUAL', auth: 'EXTERNAL', accessPolicy: { enabled: false }, enabled: true,
          authConnectionId: identityConnection(f, authConfig(upstream.url, { successPath: 'code', successValue: 0, bindings: [] }), 'no bindings'),
          fields: [{ name: 'name', type: 'string' }],
        })
        f.apis.createRow(DEFAULT_TENANT, api.id, { name: 'shared data' })
        assert.equal((await call('/open/shared')).status, 401)
        assert.deepEqual((await call('/open/shared', 'alice-token')).body.data, [{ name: 'shared data' }])
      })
    } finally {
      await f.close()
      await upstream.close()
    }
  })
