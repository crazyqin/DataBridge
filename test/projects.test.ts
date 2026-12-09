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
import { HttpError } from '../server/errors.ts'
import type { JsonObject } from '../server/json.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoTenants } from './legacy.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-projects-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-project-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const logs = new Logs(db), app = createApp({ config, db, auth, sources, apis, logs })
  return { config, db, auth, sources, apis, logs, app, async close() {
    apis.stopSchedules(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}
const definition = { name: 'Shared API', code: 'shared', path: '/open/shared', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
  fields: [{ name: 'id', type: 'string' }], filters: ['id'] }
const asJson = (value: unknown) => value as JsonObject
const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected

test('projects share APIs, preserve business data, copy membership and only remove grouping on deletion', async () => {
  const f = fixture()
  try {
    const a = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Contacts skill', description: 'Contact lookup' })
    const b = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Approval skill' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { ...definition, projectIds: [b.id, a.id, a.id] })
    f.apis.createRow(DEFAULT_TENANT, api.id, { id: 'kept-row' })
    assert.deepEqual(api.projectIds, [a.id, b.id])
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, a.id).apiCount, 1)
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, b.id).apiCount, 1)
    f.apis.projects.changeMembers(DEFAULT_TENANT, a.id, { apiIds: [api.id, api.id], operation: 'add' })
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).projectVersion, api.projectVersion)
    assert.equal((await f.app.request('/open/shared')).status, 200)
    const copy = f.apis.copy(DEFAULT_TENANT, api.id)
    assert.deepEqual(copy.projectIds, api.projectIds)
    assert.equal(copy.enabled, false)
    assert.equal((await f.apis.rows(DEFAULT_TENANT, copy.id, 1, 10)).total, 0)
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, a.id).apiCount, 2)
    f.apis.projects.changeMembers(DEFAULT_TENANT, a.id, { apiIds: [api.id], operation: 'remove' })
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id).projectIds, [b.id])
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, a.id).apiCount, 1)
    f.apis.projects.remove(DEFAULT_TENANT, b.id)
    const current = f.apis.get(DEFAULT_TENANT, api.id)
    assert.deepEqual(current.projectIds, [])
    assert.equal(current.version, api.version)
    assert.equal(current.enabled, true)
    assert.equal(current.path, api.path)
    assert.deepEqual((await f.apis.rows(DEFAULT_TENANT, api.id, 1, 10)).items[0].data, { id: 'kept-row' })
    assert.equal(f.logs.list({ tenantId: DEFAULT_TENANT, unrouted: true }, {}).items.length, 1)
    assert.equal((await f.app.request('/open/shared')).status, 200)
    f.apis.remove(DEFAULT_TENANT, copy.id)
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, a.id).apiCount, 0)
    const next = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'New project' })
    assert.notEqual(next.id, b.id, 'deleted project IDs must not be reused by stale editors')
  } finally { await f.close() }
})

test('invalid and stale saves roll back API and membership changes, and older clients preserve grouping', async () => {
  const f = fixture()
  try {
    const project = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Skill' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, undefined, { ...definition, code: 'bad', path: '/open/bad', projectIds: [9999] }), status(404))
    assert.equal(f.apis.list(DEFAULT_TENANT).length, 1)
    f.apis.projects.changeMembers(DEFAULT_TENANT, project.id, { apiIds: [api.id], operation: 'add' })
    assert.throws(() => f.apis.save(DEFAULT_TENANT, api.id, asJson({ ...api, name: 'Stale edit' })), status(409))
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).name, api.name)
    const saved = f.apis.save(DEFAULT_TENANT, api.id, { ...definition, name: 'Legacy client edit', version: api.version })
    assert.deepEqual(saved.projectIds, [project.id])
    assert.throws(() => f.apis.save(DEFAULT_TENANT, api.id, asJson({ ...saved, projectIds: [9999] })), status(404))
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id), saved)
    const cleared = f.apis.save(DEFAULT_TENANT, api.id, asJson({ ...saved, projectIds: [] }))
    assert.deepEqual(cleared.projectIds, [])
    assert.equal(f.apis.projects.get(DEFAULT_TENANT, project.id).apiCount, 0)
    assert.throws(() => f.apis.save(DEFAULT_TENANT, api.id, asJson({ ...cleared, projectIds: null })), status(400))
    assert.throws(() => f.apis.projects.changeMembers(DEFAULT_TENANT, project.id, { apiIds: [api.id, 9999], operation: 'add' }), status(404))
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id).projectIds, [])
    assert.throws(() => f.apis.projects.changeMembers(DEFAULT_TENANT, project.id, { apiIds: [api.id], operation: 'replace' }), status(400))
    for (const apiIds of [[], [0], ['1'], [1.5], Array(501).fill(api.id)]) {
      assert.throws(() => f.apis.projects.changeMembers(DEFAULT_TENANT, project.id, { apiIds, operation: 'add' }), status(400))
    }
    assert.throws(() => f.apis.save(DEFAULT_TENANT, api.id, asJson({ ...cleared, projectIds: Array(101).fill(project.id) })), status(400))
  } finally { await f.close() }
})

test('project names, descriptions and metadata edits are validated with optimistic concurrency', async () => {
  const f = fixture()
  try {
    for (const name of ['', '  ', 'x'.repeat(101), 'bad\nname']) assert.throws(() => f.apis.projects.save(DEFAULT_TENANT, undefined, { name }), status(400))
    assert.throws(() => f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Too long', description: 'x'.repeat(1001) }), status(400))
    const a = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: ' Skill ', description: ' Description ' })
    assert.equal(a.name, 'Skill'); assert.equal(a.description, 'Description')
    assert.throws(() => f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'skill' }), status(409))
    const b = f.apis.projects.save(DEFAULT_TENANT, a.id, { name: 'Updated', description: '', version: a.version })
    assert.equal(b.name, 'Updated'); assert.equal(b.description, '')
    assert.throws(() => f.apis.projects.save(DEFAULT_TENANT, a.id, { name: 'Stale', version: a.version }), status(409))
    assert.throws(() => f.apis.projects.remove(DEFAULT_TENANT, 9999), status(404))
  } finally { await f.close() }
})

test('grouping leaves snapshot job versions and next execution unchanged', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'daily', code: 'daily', path: '/open/daily', mode: 'SNAPSHOT', datasourceId: source.id,
      sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 12 * * *', cronTimezone: 'UTC', enabled: true })
    const project = f.apis.projects.save(DEFAULT_TENANT, undefined, { name: 'Scheduled skill' })
    f.apis.projects.changeMembers(DEFAULT_TENANT, project.id, { apiIds: [api.id], operation: 'add' })
    const changed = f.apis.get(DEFAULT_TENANT, api.id)
    assert.equal(changed.version, api.version)
    assert.equal(changed.nextSyncAt, api.nextSyncAt)
    assert.equal(changed.enabled, true)
    assert.ok(changed.projectVersion > api.projectVersion)
    f.apis.projects.remove(DEFAULT_TENANT, project.id)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).version, api.version)
    assert.equal(f.apis.get(DEFAULT_TENANT, api.id).nextSyncAt, api.nextSyncAt)
  } finally { await f.close() }
})

test('project endpoints require admin and CSRF, expose counts and apply membership changes atomically', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, definition)
    assert.equal((await f.app.request('/admin/projects')).status, 401)
    assert.equal((await f.app.request('/admin/projects', { method: 'POST', body: '{"name":"Denied"}' })).status, 401)
    await f.auth.bootstrap()
    const token = await f.auth.login('admin', 'synthetic-project-password', 'test')
    const cookie = `databridge_session=${token}`
    assert.equal((await f.app.request('/admin/projects', { method: 'POST', headers: { cookie }, body: '{"name":"Denied"}' })).status, 403)
    const headers = { cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'DataBridge' }
    const created = await f.app.request('/admin/projects', { method: 'POST', headers, body: '{"name":"Endpoint skill"}' })
    assert.equal(created.status, 201)
    const project = await created.json()
    assert.equal((await f.app.request(`/admin/projects/${project.id}/apis`, { method: 'PATCH', headers, body: JSON.stringify({ apiIds: [api.id], operation: 'add' }) })).status, 200)
    const response = await f.app.request('/admin/projects', { headers })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal((await response.json())[0].apiCount, 1)
    const listed = await (await f.app.request('/admin/apis', { headers })).json()
    assert.deepEqual(listed[0].projectIds, [project.id])
    assert.equal((await f.app.request(`/admin/projects/${project.id}`, { method: 'DELETE', headers })).status, 204)
    assert.equal((await f.app.request('/open/shared')).status, 200)
    assert.deepEqual(f.apis.get(DEFAULT_TENANT, api.id).projectIds, [])
  } finally { await f.close() }
})

test('v1.2.8 databases upgrade with ungrouped APIs and retain rows and open routes', async () => {
  const f = fixture()
  try {
    const original = f.apis.save(DEFAULT_TENANT, undefined, definition)
    f.apis.createRow(DEFAULT_TENANT, original.id, { id: 'legacy-row' })
    undoTenants(f.db)
    f.db.exec(`DROP TRIGGER api_key_access_delete; DROP TRIGGER api_key_access_auth; DROP TABLE api_key_access;
      DROP TABLE api_project; DROP TABLE project; ALTER TABLE api DROP COLUMN project_version; ALTER TABLE api DROP COLUMN access_policy; DROP TABLE staff_directory; DROP TABLE staff_member; DROP TABLE directory_sync; DROP TABLE api_row_filter; ALTER TABLE api DROP COLUMN row_generation; ALTER TABLE api DROP COLUMN row_filters; ALTER TABLE admin DROP COLUMN created_at; ALTER TABLE admin DROP COLUMN last_login_at; DROP TABLE audit_log; PRAGMA user_version = 8;`)
    const upgraded = openDb(f.config.dbFile)
    try {
      const apis = new Apis(upgraded, f.sources, f.config)
      const api = apis.get(DEFAULT_TENANT, original.id)
      assert.deepEqual(api.projectIds, [])
      assert.equal(api.projectVersion, 1)
      assert.equal(api.version, original.version)
      assert.equal(apis.findOpen(api.path, api.method)!.id, api.id)
      assert.deepEqual((await apis.rows(DEFAULT_TENANT, api.id, 1, 10)).items[0].data, { id: 'legacy-row' })
      assert.deepEqual(apis.projects.list(DEFAULT_TENANT), [])
    } finally { upgraded.close() }
  } finally { await f.close() }
})
