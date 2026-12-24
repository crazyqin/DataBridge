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
import type { JsonObject } from '../server/json.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { undoV24 } from './legacy.ts'

// Stored rows are read by the row worker from the filter index; these tests compare it with comparing every row.
const PG_URL = process.env.TEST_PG_URL

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-rows-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'test-password-123', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile)
  const sources = new Sources(db, config)
  const apis = new Apis(db, sources, config)
  const logs = new Logs(db)
  const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs })
  const open = async (path: string) => {
    const response = await app.request(path)
    return { status: response.status, json: await response.json() }
  }
  const generations = (apiId: number) => (db.prepare('SELECT DISTINCT generation FROM api_row WHERE api_id = ? ORDER BY generation')
    .all(apiId) as { generation: number }[]).map(row => row.generation)
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 2000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(done(), 'background row work did not finish')
  }
  return { config, db, sources, apis, logs, open, generations, settle,
    async close() { apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('filtered and paged stored-row calls give the same results from the index as from comparing every row', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true, maxRows: 4,
      fields: [{ name: 'id', type: 'integer' }, { name: 'amount', type: 'decimal' }, { name: 'name', type: 'string' }, { name: 'flag', type: 'boolean' }],
      filters: ['amount', 'name', 'flag'],
    })
    const rows: JsonObject[] = [
      { id: 1, amount: '1.50', name: 'a', flag: true }, { id: 2, amount: 1.5, name: 'b', flag: false }, { id: 3, amount: 2, name: '', flag: true },
      { id: 4, name: 'a' }, { id: 5, amount: '10', name: 'a', flag: false }, { id: 6, amount: '1e1', name: 'c' },
    ]
    const keys = rows.map(row => f.apis.createRow(DEFAULT_TENANT, api.id, row).key)
    f.apis.updateRemark(DEFAULT_TENANT, api.id, keys[0], 1, 'checked')
    const queries = ['', '?amount=1.5', '?amount=1.500', '?amount=10', '?amount=', '?name=a', '?name=', '?flag=true', '?flag=false&name=a',
      '?amount=1.5&flag=true', '?name=a&page=1&pageSize=2', '?name=a&page=2&pageSize=2', '?amount=10&_page=1&_pageSize=1', '?name=zzz', '?flag=']
    const results = async () => Promise.all(queries.map(async query => {
      const { status, json } = await f.open(`/open/manual${query}`)
      return { status, data: json.data, total: json.meta?.total, count: json.meta?.count }
    }))
    const indexed = await results()
    assert.deepEqual(indexed[1].data.map((row: { id: number }) => row.id), [1, 2])
    assert.equal(indexed[1].data[0].__databridge_remark, 'checked')
    assert.deepEqual(indexed[3].data.map((row: { id: number }) => row.id), [5, 6])
    assert.deepEqual(indexed[4].data.map((row: { id: number }) => row.id), [4])
    assert.deepEqual(indexed[6].data.map((row: { id: number }) => row.id), [3])
    assert.deepEqual(indexed[8].data.map((row: { id: number }) => row.id), [5])
    assert.deepEqual(indexed[10].data.map((row: { id: number }) => row.id), [1, 4])
    assert.deepEqual([indexed[11].data.map((row: { id: number }) => row.id), indexed[11].total], [[5], 3])
    assert.equal(indexed[0].status, 422) // six rows exceed maxRows 4
    assert.equal((await f.open('/open/manual?id=1')).status, 400) // not a filter

    // Without complete indexes calls compare every row; with some, they compare the rows those indexes leave.
    const complete = f.db.prepare('SELECT * FROM api_row_index WHERE api_id = ?').all(api.id)
    f.db.prepare('DELETE FROM api_row_index WHERE api_id = ?').run(api.id)
    assert.deepEqual(await results(), indexed)
    f.db.prepare("INSERT INTO api_row_index (api_id, generation, name, type, status) SELECT api_id, generation, name, type, 'READY' FROM api_row_filter WHERE api_id = ? AND name = 'amount' LIMIT 1").run(api.id)
    assert.deepEqual(await results(), indexed)
    f.db.prepare('DELETE FROM api_row_index WHERE api_id = ?').run(api.id)
    const restore = f.db.prepare('INSERT INTO api_row_index (api_id, generation, name, type, status, rows, built) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const row of complete) restore.run(row.api_id, row.generation, row.name, row.type, row.status, row.rows, row.built)

    // Row edits keep the index current; adding a filter re-indexes the stored rows in place.
    f.apis.updateRow(DEFAULT_TENANT, api.id, keys[1], 1, { id: 2, amount: 3, name: 'b', flag: false })
    f.apis.deleteRow(DEFAULT_TENANT, api.id, keys[4], 1)
    assert.deepEqual((await f.open('/open/manual?amount=1.5')).json.data.map((row: { id: number }) => row.id), [1])
    assert.deepEqual((await f.open('/open/manual?amount=3')).json.data.map((row: { id: number }) => row.id), [2])
    assert.deepEqual((await f.open('/open/manual?amount=10')).json.data.map((row: { id: number }) => row.id), [6])
    const current = f.apis.get(DEFAULT_TENANT, api.id)
    f.apis.save(DEFAULT_TENANT, api.id, { ...current, filters: ['id', 'name'], version: current.version, projectVersion: current.projectVersion } as never)
    assert.deepEqual((await f.open('/open/manual?id=6&name=c')).json.data, [{ id: 6, amount: 10, name: 'c', flag: null }])
    assert.equal((await f.open('/open/manual?amount=3')).status, 400)
  } finally { await f.close() }
})

test('a snapshot filter change builds only the missing indexes, without copying rows; calls stay correct meanwhile', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'snapshot', code: 'snapshot', path: '/open/snapshot', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
      sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', maxRows: 10_000, fields: [{ name: 'team', type: 'string' }], filters: ['team'],
    })
    f.db.prepare(`WITH RECURSIVE items(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM items WHERE id < 2500)
      INSERT INTO api_row (api_id, row_key, data, position, updated_at)
      SELECT ?, printf('key-%05d', id), json_object('id', id, 'team', 't' || (id % 3), 'size', id % 7, 'note', CASE WHEN id % 5 = 0 THEN NULL ELSE '' END),
        id, '2026-01-01' FROM items`).run(api.id)
    f.db.prepare("UPDATE api_row SET remark = 'kept', version = 4 WHERE api_id = ? AND row_key = 'key-00009'").run(api.id)
    await f.apis.moveRow(DEFAULT_TENANT, api.id, 'key-00009', 1)
    const states = () => Object.fromEntries(f.apis.indexState(DEFAULT_TENANT, api.id).map(state => [`${state.name}:${state.type}`, state.status]))
    const keys = (name: string, type: string) => Number(f.db.prepare('SELECT count(*) AS n FROM api_row_filter WHERE api_id = ? AND name = ? AND type = ?')
      .get(api.id, name, type)!.n)
    const change = (fields: unknown[], filters: string[]) => {
      const current = f.apis.get(DEFAULT_TENANT, api.id)
      f.apis.save(DEFAULT_TENANT, api.id, { ...current, fields, filters, version: current.version, projectVersion: current.projectVersion } as never)
    }
    // Rows written before any index exists (as by 2.3.1 before its first sync) get one built.
    change([{ name: 'team', type: 'string' }, { name: 'size', type: 'integer' }], ['team', 'size'])
    // Remarks and manual order stay editable: building an index does not copy the rows.
    f.apis.updateRemark(DEFAULT_TENANT, api.id, 'key-00001', 1, 'during')
    const during = (await f.open('/open/snapshot?team=t0&size=3&page=1&pageSize=5')).json
    await f.settle(() => Object.values(states()).every(status => status === 'READY'))
    assert.deepEqual(states(), { 'team:string': 'READY', 'size:integer': 'READY' })
    assert.deepEqual(f.generations(api.id), [0])
    const after = (await f.open('/open/snapshot?team=t0&size=3&page=1&pageSize=5')).json
    assert.deepEqual(after.data, during.data)
    assert.equal(after.meta.total, 119)
    assert.deepEqual(after.data[0], { id: 3, team: 't0', size: 3, note: '' })
    const first = (await f.open('/open/snapshot?team=t0&size=2&page=1&pageSize=1')).json.data[0]
    assert.deepEqual(first, { id: 9, team: 't0', size: 2, note: '', __databridge_remark: 'kept' })
    assert.equal((await f.apis.rows(DEFAULT_TENANT, api.id, 1, 1)).items[0].version, 4)
    assert.deepEqual([keys('team', 'string'), keys('size', 'integer')], [2500, 2500])

    // Renaming the API rebuilds nothing; changing size to a string builds only that index, and the old keys go.
    const built = f.db.prepare("SELECT finished_at AS at FROM api_row_index WHERE api_id = ? AND name = 'team'").get(api.id)!.at
    const renamed = f.apis.get(DEFAULT_TENANT, api.id)
    f.apis.save(DEFAULT_TENANT, api.id, { ...renamed, name: 'renamed', version: renamed.version, projectVersion: renamed.projectVersion } as never)
    change([{ name: 'team', type: 'string' }, { name: 'size', type: 'string' }, { name: 'note', type: 'string' }], ['team', 'size', 'note'])
    await f.settle(() => Object.values(states()).every(status => status === 'READY') && keys('size', 'integer') === 0)
    assert.equal(f.db.prepare("SELECT finished_at AS at FROM api_row_index WHERE api_id = ? AND name = 'team'").get(api.id)!.at, built)
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM api_row_index WHERE api_id = ? AND status = 'RETIRED'").get(api.id)!.n, 0)
    // The empty string and null keep their meanings: an empty filter on a string field matches the empty strings only.
    assert.equal((await f.open('/open/snapshot?note=&page=1&pageSize=1')).json.meta.total, 2000)

    // A filter removed and configured again before its keys are all removed is built again.
    change([{ name: 'team', type: 'string' }, { name: 'size', type: 'string' }, { name: 'note', type: 'string' }], ['team', 'note'])
    change([{ name: 'team', type: 'string' }, { name: 'size', type: 'string' }, { name: 'note', type: 'string' }], ['team', 'size', 'note'])
    await f.settle(() => Object.values(states()).every(status => status === 'READY'))
    await f.settle(() => !f.db.prepare("SELECT 1 FROM api_row_index WHERE api_id = ? AND status != 'READY'").get(api.id))
    assert.equal(keys('size', 'string'), 2500)
    assert.equal((await f.open('/open/snapshot?size=3&page=1&pageSize=1')).json.meta.total, 357)

    // A filter on a field no row has needs no index: it waits for the next sync, and calls are answered without one.
    // A missing field has the key of null, which an empty filter on a non-string field matches.
    change([{ name: 'team', type: 'string' }, { name: 'region', type: 'integer' }], ['team', 'region'])
    await f.settle(() => states()['region:integer'] === 'NEEDS_SYNC')
    assert.equal(keys('region', 'integer'), 0)
    assert.equal((await f.open('/open/snapshot?team=t1&region=&page=1&pageSize=1')).json.meta.total, 834)
    assert.equal((await f.open('/open/snapshot?team=t1&region=7&page=1&pageSize=1')).json.meta.total, 0)
    assert.equal((await f.open('/open/snapshot?region=7')).json.meta.count, 0)

    // Changing mode switches to an empty generation; the old rows are removed in the background.
    const latest = f.apis.get(DEFAULT_TENANT, api.id)
    f.apis.save(DEFAULT_TENANT, api.id, { ...latest, mode: 'MANUAL', version: latest.version, projectVersion: latest.projectVersion } as never)
    assert.equal((await f.apis.rows(DEFAULT_TENANT, api.id, 1, 10)).total, 0)
    await f.settle(() => f.generations(api.id).length === 0)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM api_row_filter WHERE api_id = ?').get(api.id)!.n, 0)
  } finally { await f.close() }
})

test('a sync writes a new generation while calls keep reading the previous snapshot', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const f = fixture()
  const url = new URL(PG_URL!)
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
    let size = 30_000
    const api = () => f.apis.get(DEFAULT_TENANT, created.id)
    const current = () => (f.db.prepare('SELECT row_generation AS n FROM api WHERE id = ?').get(created.id) as { n: number }).n
    // Wait until the next generation is being written and is not yet current.
    const writing = async () => {
      const previous = current()
      await f.settle(() => f.generations(created.id).some(generation => generation > previous) && current() === previous)
    }
    const created = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'sync', code: 'sync', path: '/open/sync', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
      sql: `SELECT g AS id, 'v1' AS version, g % 10 AS bucket FROM generate_series(1, ${size}) g`, keyFields: ['id'], cron: '0 0 3 * * *',
      maxRows: 100_000, fields: [{ name: 'bucket', type: 'integer' }], filters: ['bucket'],
    })
    assert.deepEqual(await f.apis.sync(DEFAULT_TENANT, created.id), { count: size })
    f.apis.updateRemark(DEFAULT_TENANT, created.id, (await f.apis.rows(DEFAULT_TENANT, created.id, 1, 1)).items[0].key, 1, 'carried')
    const before = api()
    await f.settle(() => f.generations(created.id).length === 1)
    size = 20_000
    f.apis.save(DEFAULT_TENANT, created.id, { ...before, sql: `SELECT g AS id, 'v2' AS version, g % 10 AS bucket FROM generate_series(1, ${size}) g`,
      version: before.version, projectVersion: before.projectVersion } as never)
    const sync = f.apis.sync(DEFAULT_TENANT, created.id)
    await writing()
    const during = (await f.open('/open/sync?bucket=1&page=1&pageSize=1')).json
    assert.deepEqual([during.data[0].version, during.meta.total], ['v1', 3000])
    assert.deepEqual(await sync, { count: 20_000 })
    const after = (await f.open('/open/sync?bucket=1&page=1&pageSize=1')).json
    assert.deepEqual([after.data[0], after.meta.total], [{ id: 1, version: 'v2', bucket: 1, __databridge_remark: 'carried' }, 2000])
    await f.settle(() => f.generations(created.id).length === 1)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM api_row_filter WHERE api_id = ?').get(created.id)!.n, 20_000)
    // A configuration change during the write leaves the previous snapshot in place and removes the partial one.
    const changing = api()
    const failed = f.apis.sync(DEFAULT_TENANT, created.id)
    await writing()
    f.apis.save(DEFAULT_TENANT, created.id, { ...changing, name: 'renamed', version: changing.version, projectVersion: changing.projectVersion } as never)
    await assert.rejects(failed, /同步期间 API 配置已变更/)
    await f.settle(() => f.generations(created.id).length === 1)
    assert.equal((await f.open('/open/sync?bucket=1&page=1&pageSize=1')).json.meta.total, 2000)
  } finally { await f.close() }
})

test('a sync records where its time went, stage by stage, and how far a running sync got', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const f = fixture()
  const url = new URL(PG_URL!)
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
    const created = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'stats', code: 'stats', path: '/open/stats', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
      sql: 'SELECT g AS id, g % 10 AS bucket, md5(g::text) AS label FROM generate_series(1, 20000) g', keyFields: ['id'], cron: '0 0 3 * * *',
      maxRows: 100_000, fields: [{ name: 'bucket', type: 'integer' }, { name: 'label', type: 'string' }], filters: ['bucket', 'label'],
    })
    await f.apis.sync(DEFAULT_TENANT, created.id)
    const running = f.apis.sync(DEFAULT_TENANT, created.id)
    // While it runs, the history shows its stage and the rows written so far.
    await f.settle(() => {
      const stats = f.apis.syncHistory(DEFAULT_TENANT, created.id).items[0].stats
      return stats !== null && stats.stage === 'write' && stats.written > 0
    })
    assert.equal(f.apis.syncHistory(DEFAULT_TENANT, created.id).items[0].status, 'RUNNING')
    await running
    await f.settle(() => f.apis.syncHistory(DEFAULT_TENANT, created.id).items[0].stats?.cleanupMs !== null)
    const { status, rowCount, stats } = f.apis.syncHistory(DEFAULT_TENANT, created.id).items[0]
    assert.deepEqual([status, rowCount, stats!.stage, stats!.rows, stats!.written, stats!.failedStage], ['SUCCESS', 20_000, 'done', 20_000, 20_000, null])
    const parts = stats!.connectMs + stats!.queryMs + stats!.prepareMs + stats!.writeMs + stats!.indexMs + stats!.waitMs + stats!.switchMs
    assert.ok(parts <= stats!.totalMs + 7, `stages ${parts} ms > total ${stats!.totalMs} ms`)
    assert.ok(stats!.writeMs > 0 && stats!.indexMs > 0 && stats!.queryMs > 0 && stats!.batches > 2)
    assert.ok(stats!.rowsPerSecond! > 0 && stats!.cleanupMs! >= 0)
    // A failed sync records the stage it failed in.
    const current = f.apis.get(DEFAULT_TENANT, created.id)
    f.apis.save(DEFAULT_TENANT, created.id, { ...current, sql: 'SELECT 1 / 0 AS id', version: current.version, projectVersion: current.projectVersion } as never)
    await assert.rejects(f.apis.sync(DEFAULT_TENANT, created.id))
    const failed = f.apis.syncHistory(DEFAULT_TENANT, created.id).items[0]
    assert.deepEqual([failed.status, failed.stats!.failedStage], ['FAILED', 'query'])
  } finally { await f.close() }
})

test('deleting an API removes its rows in short transactions, refuses changes meanwhile, and a restart finishes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-remove-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  const start = () => {
    const db = openDb(config.dbFile)
    const sources = new Sources(db, config)
    return { db, sources, apis: new Apis(db, sources, config) }
  }
  let current = start()
  try {
    const { db, apis } = current
    const create = (path: string) => apis.save(DEFAULT_TENANT, undefined, {
      name: path, code: path.slice(6), path, mode: 'MANUAL', auth: 'PUBLIC', enabled: true, maxRows: 10,
      fields: [{ name: 'id', type: 'integer' }, { name: 'team', type: 'string' }], filters: ['team'],
    })
    const fill = (id: number) => {
      db.prepare(`WITH RECURSIVE items(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM items WHERE n < 6000)
        INSERT INTO api_row (api_id, row_key, data, position, updated_at) SELECT ?, printf('k%05d', n), json_object('id', n, 'team', 't' || (n % 4)), n, 'now' FROM items`).run(id)
      db.prepare(`INSERT INTO api_row_filter (api_id, generation, name, type, value, row_key)
        SELECT api_id, generation, 'team', 'string', json_quote(json_extract(data, '$.team')), row_key FROM api_row WHERE api_id = ?`).run(id)
    }
    const first = create('/open/first'), second = create('/open/second')
    fill(first.id)
    fill(second.id)
    await apis.remove(DEFAULT_TENANT, first.id)
    assert.equal(db.prepare('SELECT count(*) AS n FROM api WHERE id = ?').get(first.id)!.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM api_row WHERE api_id = ?').get(first.id)!.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM api_removal').get()!.n, 0)

    // A deletion interrupted by a restart: the API is disabled, recorded, and cannot be changed.
    db.prepare('UPDATE api SET enabled = 0 WHERE id = ?').run(second.id)
    db.prepare("INSERT INTO api_removal (api_id, started_at) VALUES (?, 'now')").run(second.id)
    const latest = apis.get(DEFAULT_TENANT, second.id)
    assert.throws(() => apis.save(DEFAULT_TENANT, second.id, { ...latest, version: latest.version, projectVersion: latest.projectVersion } as never), /正在删除/)
    await assert.rejects(apis.sync(DEFAULT_TENANT, second.id), /正在删除/)
    assert.throws(() => apis.createRow(DEFAULT_TENANT, second.id, { id: 1 }), /正在删除/)
    await apis.close()
    db.close()
    current = start()
    current.apis.startSchedules()
    for (let i = 0; i < 400 && current.db.prepare('SELECT count(*) AS n FROM api WHERE id = ?').get(second.id)!.n; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(current.db.prepare('SELECT count(*) AS n FROM api_row').get()!.n, 0)
    assert.equal(current.db.prepare('SELECT count(*) AS n FROM api_row_filter').get()!.n, 0)
    assert.equal(current.db.prepare('SELECT count(*) AS n FROM api_removal').get()!.n, 0)
  } finally {
    current.apis.stopSchedules()
    await current.apis.close()
    await current.sources.closeAll()
    if (current.db.isOpen) current.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('upgrading keeps the filter index of each current generation and drops keys of other generations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-index-upgrade-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  try {
    let db = openDb(config.dbFile)
    let sources = new Sources(db, config)
    let apis = new Apis(db, sources, config)
    const api = apis.save(DEFAULT_TENANT, undefined, {
      name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true, maxRows: 100,
      fields: [{ name: 'id', type: 'integer' }, { name: 'amount', type: 'decimal' }, { name: 'team', type: 'string' }], filters: ['amount', 'team'],
    })
    for (let id = 1; id <= 30; id++) apis.createRow(DEFAULT_TENANT, api.id, { id, amount: `${id % 3}.50`, team: `t${id % 2}` })
    await apis.close()
    // Back to 2.3.1: keys without a type, api.row_filters naming the indexed filters, and keys of an abandoned generation.
    undoV24(db)
    db.exec('PRAGMA user_version = 21')
    db.prepare("INSERT INTO api_row_filter (api_id, generation, name, value, row_key) VALUES (?, 99, 'team', '\"t0\"', 'gone')").run(api.id)
    assert.equal(db.prepare('SELECT row_filters AS f FROM api WHERE id = ?').get(api.id)!.f, JSON.stringify([['amount', 'decimal'], ['team', 'string']]))
    db.close()

    db = openDb(config.dbFile)
    sources = new Sources(db, config)
    apis = new Apis(db, sources, config)
    const states = apis.indexState(DEFAULT_TENANT, api.id).map(state => [state.name, state.type, state.status, state.rows])
    assert.deepEqual(states, [['amount', 'decimal', 'READY', 30], ['team', 'string', 'READY', 30]])
    assert.equal(db.prepare('SELECT count(*) AS n FROM api_row_filter WHERE api_id = ?').get(api.id)!.n, 60)
    assert.equal(db.prepare("SELECT count(*) AS n FROM api_row_filter WHERE type = 'decimal' AND name = 'amount'").get()!.n, 30)
    const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs: new Logs(db) })
    const body = await (await app.request('/open/manual?amount=1.5&team=t1')).json()
    assert.deepEqual(body.data.map((row: { id: number }) => row.id), [1, 7, 13, 19, 25])
    await apis.close()
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a failed index build is shown with its reason and can be built again', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, {
      name: 'snapshot', code: 'snapshot', path: '/open/snapshot', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
      sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', maxRows: 10_000, fields: [{ name: 'team', type: 'string' }], filters: [],
    })
    f.db.prepare(`WITH RECURSIVE items(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM items WHERE id < 100)
      INSERT INTO api_row (api_id, row_key, data, position, updated_at) SELECT ?, printf('key-%05d', id), json_object('id', id, 'team', 't' || (id % 3)), id, 'now' FROM items`).run(api.id)
    // A row the worker cannot read makes the build fail.
    f.db.prepare("UPDATE api_row SET data = '{broken' WHERE api_id = ? AND row_key = 'key-00050'").run(api.id)
    const current = f.apis.get(DEFAULT_TENANT, api.id)
    f.apis.save(DEFAULT_TENANT, api.id, { ...current, filters: ['team'], version: current.version, projectVersion: current.projectVersion } as never)
    await f.settle(() => f.apis.indexState(DEFAULT_TENANT, api.id)[0].status === 'FAILED')
    assert.ok(f.apis.indexState(DEFAULT_TENANT, api.id)[0].error)
    f.db.prepare(`UPDATE api_row SET data = json_object('id', 50, 'team', 't2') WHERE api_id = ? AND row_key = 'key-00050'`).run(api.id)
    f.apis.rebuildIndexes(DEFAULT_TENANT, api.id)
    await f.settle(() => f.apis.indexState(DEFAULT_TENANT, api.id)[0].status === 'READY')
    assert.equal((await f.open('/open/snapshot?team=t2&page=1&pageSize=1')).json.meta.total, 33)
  } finally { await f.close() }
})

test('datetime filters compare points in time, with and without an offset; an index built for another time zone is built again', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const fields = [{ name: 'id', type: 'integer' }, { name: 'at', type: 'datetime' }]
    const manual = f.apis.save(DEFAULT_TENANT, undefined, { name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true, fields, filters: ['at'] })
    // 2026-03-01 08:00 in the server's time zone, as the same moment in UTC and with an offset.
    const local = '2026-03-01T08:00:00', utc = new Date(2026, 2, 1, 8).toISOString().slice(0, 19) + 'Z'
    const offset = new Date(Date.parse(utc) + 2 * 3_600_000).toISOString().slice(0, 19) + '+02:00'
    for (const [id, at] of [[1, local], [2, utc], [3, offset], [4, '2026-03-01T08:00:01'], [5, null]] as const) f.apis.createRow(DEFAULT_TENANT, manual.id, { id, at })
    const ids = async (path: string, at: string) => (await f.open(`${path}?at=${encodeURIComponent(at)}`)).json.data.map((row: { id: number }) => row.id)
    for (const at of [local, utc, offset]) assert.deepEqual(await ids('/open/manual', at), [1, 2, 3], at)
    assert.deepEqual(await ids('/open/manual', ''), [5])

    const snapshot = f.apis.save(DEFAULT_TENANT, undefined, { name: 'snapshot', code: 'snapshot', path: '/open/snapshot', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true,
      datasourceId: source.id, sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', fields, filters: [] })
    f.db.prepare(`INSERT INTO api_row (api_id, row_key, data, position, updated_at) SELECT ?, row_key, data, position, updated_at FROM api_row WHERE api_id = ?`).run(snapshot.id, manual.id)
    const current = f.apis.get(DEFAULT_TENANT, snapshot.id)
    f.apis.save(DEFAULT_TENANT, snapshot.id, { ...current, filters: ['at'], version: current.version, projectVersion: current.projectVersion } as never)
    const ready = (apis: Apis) => apis.indexState(DEFAULT_TENANT, snapshot.id)[0].status === 'READY'
    await f.settle(() => ready(f.apis))
    for (const at of [local, utc, offset]) assert.deepEqual(await ids('/open/snapshot', at), [1, 2, 3], at)

    // As 2.6.2 left them: keys of the text, under the bare type. A start replaces them, in place or in the background.
    const [{ type }] = f.apis.indexState(DEFAULT_TENANT, snapshot.id)
    assert.equal(type, `datetime ${Intl.DateTimeFormat().resolvedOptions().timeZone}`)
    f.db.exec("UPDATE api_row_index SET type = 'datetime'; UPDATE api_row_filter SET type = 'datetime', value = 'text ' || value")
    const restarted = new Apis(f.db, f.sources, f.config)
    try {
      restarted.startSchedules()
      await f.settle(() => ready(restarted) && !f.db.prepare("SELECT 1 FROM api_row_filter WHERE type = 'datetime'").get()
        && !f.db.prepare("SELECT 1 FROM api_row_index WHERE type = 'datetime'").get())
      for (const id of [manual.id, snapshot.id]) assert.equal(f.db.prepare('SELECT count(DISTINCT value) AS n FROM api_row_filter WHERE api_id = ?').get(id)!.n, 3)
      for (const path of ['/open/manual', '/open/snapshot']) for (const at of [local, utc, offset]) assert.deepEqual(await ids(path, at), [1, 2, 3], `${path} ${at}`)
    } finally { restarted.stopSchedules(); await restarted.close() }
  } finally { await f.close() }
})

test('moving rows gives the order of a list whose items are moved, however often; one change of the order at a time', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'snapshot', code: 'snapshot', path: '/open/snapshot', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true,
      datasourceId: source.id, sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', fields: [{ name: 'id', type: 'integer' }], filters: [] })
    const insert = f.db.prepare("INSERT INTO api_row (api_id, row_key, data, position, updated_at) VALUES (?, ?, json_object('id', ?), ?, 'now')")
    const order: number[] = []
    for (let id = 1; id <= 9; id++) { insert.run(api.id, `k${id}`, id, id); order.push(id) }
    const stored = () => (f.db.prepare('SELECT row_key AS key FROM api_row WHERE api_id = ? ORDER BY sort IS NULL, sort, position').all(api.id) as { key: string }[]).map(row => Number(row.key.slice(1)))
    const move = async (id: number, position: number) => {
      await f.apis.moveRow(DEFAULT_TENANT, api.id, `k${id}`, position)
      order.splice(order.indexOf(id), 1)
      order.splice(Math.min(position, order.length + 1) - 1, 0, id)
      assert.deepEqual(stored(), order, `${id} to ${position}`)
    }
    for (const [id, position] of [[3, 1], [3, 1], [3, 9], [9, 2], [1, 5], [1, 100]]) await move(id, position)
    // Always between the same two neighbours: the numbers between them run out, and the rows are numbered again.
    for (let i = 0; i < 130; i++) await move(order.at(-1)!, 2)
    for (let i = 0; i < 60; i++) await move(1 + (i * 5) % 9, 1 + (i * 7) % 9)
    assert.deepEqual((await f.open('/open/snapshot')).json.data.map((row: { id: number }) => row.id), order)

    const [first, second] = await Promise.allSettled([f.apis.moveRow(DEFAULT_TENANT, api.id, 'k1', 1), f.apis.moveRow(DEFAULT_TENANT, api.id, 'k2', 1)])
    assert.equal(first.status, 'fulfilled')
    assert.equal((second as PromiseRejectedResult).reason.status, 409)
    await assert.rejects(f.apis.moveRow(DEFAULT_TENANT, api.id, 'none', 1), /记录不存在/)
    await f.apis.resetSort(DEFAULT_TENANT, api.id)
    assert.deepEqual(stored(), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  } finally { await f.close() }
})

test('filters changed while their indexes are built all get one', async () => {
  const f = fixture()
  try {
    const source = f.sources.save(DEFAULT_TENANT, undefined, { name: 'unused', host: 'localhost', database: 'unused', username: 'unused', password: 'unused' })
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'snapshot', code: 'snapshot', path: '/open/snapshot', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true,
      datasourceId: source.id, sql: 'SELECT 1 AS id', keyFields: ['id'], cron: '0 0 3 * * *', fields: ['a', 'b', 'c'].map(name => ({ name, type: 'string' })), filters: [] })
    f.db.prepare(`WITH RECURSIVE items(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM items WHERE id < 20000)
      INSERT INTO api_row (api_id, row_key, data, position, updated_at) SELECT ?, printf('key-%05d', id), json_object('a', id, 'b', id % 9, 'c', id % 5), id, 'now' FROM items`).run(api.id)
    const change = (filters: string[]) => {
      const current = f.apis.get(DEFAULT_TENANT, api.id)
      f.apis.save(DEFAULT_TENANT, api.id, { ...current, filters, version: current.version, projectVersion: current.projectVersion } as never)
    }
    change(['a', 'b'])
    await f.settle(() => f.apis.indexState(DEFAULT_TENANT, api.id)[0].built > 0)
    assert.equal(f.apis.indexState(DEFAULT_TENANT, api.id)[0].status, 'BUILDING')
    change(['b', 'c'])
    await f.settle(() => f.apis.indexState(DEFAULT_TENANT, api.id).every(index => index.status === 'READY'))
    assert.deepEqual(f.apis.indexState(DEFAULT_TENANT, api.id).map(index => [index.name, index.rows]), [['b', 20000], ['c', 20000]])
  } finally { await f.close() }
})

test('the row list finds numbers and booleans as they are shown', async () => {
  const f = fixture()
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true,
      fields: [{ name: 'id', type: 'integer' }, { name: 'amount', type: 'decimal' }, { name: 'ok', type: 'boolean' }], filters: [] })
    const insert = f.db.prepare('INSERT INTO api_row (api_id, generation, row_key, data, position, updated_at) SELECT id, row_generation, ?, ?, ?, ? FROM api')
    insert.run('a', '{"id":7,"amount":12345678901234567.89,"ok":true}', 1, 'now')
    insert.run('b', '{"id":8,"amount":3200.50,"ok":false,"note":"100% _x"}', 2, 'now') // as a sync stores a numeric(12,2)
    const found = async (search: string) => (await f.apis.rows(DEFAULT_TENANT, api.id, 1, 50, search)).items.map(item => item.key)
    for (const [search, keys] of [['3200.50', ['b']], ['12345678901234567.89', ['a']], ['true', ['a']], ['FALSE', ['b']], ['0% _', ['b']], ['%', ['b']], ['9999', []]] as const) {
      assert.deepEqual(await found(search), keys, search)
    }
  } finally { await f.close() }
})

test('a call that comes just as an idle row reader is stopped gets another one', async () => {
  const f = fixture(), real = globalThis.setTimeout
  try {
    const api = f.apis.save(DEFAULT_TENANT, undefined, { name: 'manual', code: 'manual', path: '/open/manual', mode: 'MANUAL', auth: 'PUBLIC', enabled: true, fields: [{ name: 'id', type: 'integer' }], filters: [] })
    f.apis.createRow(DEFAULT_TENANT, api.id, { id: 1 })
    // The idle time (60 seconds) passes at once.
    let stopped: Promise<{ status: number }> | undefined
    globalThis.setTimeout = ((fn: () => void, ms: number) => ms === 60_000
      ? real(() => { fn(); stopped ??= f.open('/open/manual') }, 10) : real(fn, ms)) as never
    assert.equal((await f.open('/open/manual')).status, 200)
    await f.settle(() => stopped !== undefined)
    assert.equal((await stopped)!.status, 200)
  } finally { globalThis.setTimeout = real; await f.close() }
})
