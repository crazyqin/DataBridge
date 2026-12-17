// One benchmark run of one DataBridge version on a copy of the base database. Prints a JSON result line.
//   node run.mjs <label> <server dir> <base db> [scenario]
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [label, server, base, scenario = 'standard'] = process.argv.slice(2)
// Where the base databases, secret.key and these scripts are; results and logs go here too.
const BENCH = process.env.BENCH_DIR ?? new URL('.', import.meta.url).pathname
const dir = join(BENCH, `run-${label}`)
const PORT = 18800
// The realtime API under load (API 27 in the base database, with identity verification and an access policy).
const REALTIME = process.env.BENCH_REALTIME_PATH ?? '/open/bench/realtime'
const statsFile = join(dir, 'stats.json')
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir)
copyFileSync(base, join(dir, 'databridge.db'))
copyFileSync(join(BENCH, 'secret.key'), join(dir, 'secret.key'))
const dbFile = join(dir, 'databridge.db')
const schema = Number(new DatabaseSync(dbFile, { readOnly: true }).prepare('PRAGMA user_version').get().user_version)
const modern = schema >= 23
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const identity = spawn(process.execPath, [join(BENCH, 'identity.mjs')], { stdio: 'ignore' })
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', join(BENCH, 'preload.mjs'), ...(process.env.BENCH_STALL ? ['--import', join(BENCH, 'stall.mjs')] : []), 'server/main.ts'],
  { cwd: server, env: { ...process.env, DATA_DIR: dir, PORT: String(PORT), BENCH_STATS: statsFile, TZ: 'Asia/Shanghai', WEB_DIR: '/nonexistent' },
    stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', chunk => { output += chunk })
child.stderr.on('data', chunk => { output += chunk })
const base_url = `http://127.0.0.1:${PORT}`
for (let i = 0; ; i++) {
  try { if ((await fetch(`${base_url}/healthz`)).ok) break } catch {}
  if (i > 600) throw new Error('server did not start:\n' + output)
  await sleep(100)
}
const login = await fetch(`${base_url}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'DataBridge' },
  body: JSON.stringify({ username: 'admin', password: 'bench-pass-2026' }) })
const cookie = login.headers.get('set-cookie').split(';')[0]
const admin = async (path, init = {}, tenant = 'wj') => {
  const response = await fetch(`${base_url}${path}`, { ...init, headers: { Cookie: cookie, 'X-Requested-With': 'DataBridge', 'X-DataBridge-Tenant': tenant,
    'Content-Type': 'application/json', ...init.headers } })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

// ---- state read straight from the database file (read-only), the same for every version ----
const read = fn => { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return fn(db) } finally { db.close() } }
const generations = () => read(db => db.prepare('SELECT count(DISTINCT generation) AS n FROM api_row WHERE api_id = 28').get().n)
const signature = filters => JSON.stringify(filters.map(name => [name, name === 'id' ? 'integer' : 'string']))
function indexed(filters) {
  return read(db => {
    if (!modern) return db.prepare('SELECT row_filters AS f FROM api WHERE id = 28').get().f === signature(filters)
    const states = db.prepare('SELECT a.row_generation AS g, i.name, i.status FROM api a JOIN api_row_index i ON i.api_id = a.id AND i.generation = a.row_generation WHERE a.id = 28').all()
    return filters.every(name => states.some(state => state.name === name && ['READY', 'NEEDS_SYNC'].includes(state.status)))
  })
}
const idle = () => read(db => {
  const keys = db.prepare('SELECT count(DISTINCT generation) AS n FROM api_row_filter WHERE api_id = 28').get().n
  const retired = modern ? db.prepare("SELECT count(*) AS n FROM api_row_index WHERE status IN ('RETIRED', 'BUILDING')").get().n : 0
  return generations() <= 1 && keys <= 1 && retired === 0
})
async function until(condition, timeoutMs = 1_800_000) {
  const started = performance.now()
  while (!condition()) {
    if (performance.now() - started > timeoutMs) throw new Error('timed out')
    await sleep(100)
  }
  return performance.now() - started
}
function consistency() {
  return read(db => {
    const generation = db.prepare('SELECT row_generation AS g FROM api WHERE id = 28').get().g
    const rows = createHash('sha256'), keys = createHash('sha256')
    let rowCount = 0, keyCount = 0
    for (const row of db.prepare('SELECT row_key, data FROM api_row WHERE api_id = 28 AND generation = ? ORDER BY row_key').iterate(generation)) {
      rows.update(row.row_key); rows.update(row.data); rowCount++
    }
    for (const row of db.prepare('SELECT name, value, row_key FROM api_row_filter WHERE api_id = 28 AND generation = ? ORDER BY name, value, row_key').iterate(generation)) {
      keys.update(`${row.name}\u0000${row.value}\u0000${row.row_key}\n`); keyCount++
    }
    return { rows: rowCount, rowsHash: rows.digest('hex').slice(0, 16), keys: keyCount, keysHash: keys.digest('hex').slice(0, 16) }
  })
}

// ---- load while measuring: admin pages, realtime calls with identity verification, and the WAL file ----
function load() {
  const admins = [], realtime = [], failures = { admin: 0, realtime: 0 }
  let walPeak = 0, running = true
  const loops = [
    (async () => {
      while (running) {
        const started = performance.now()
        try { await admin('/admin/apis'); admins.push(performance.now() - started) } catch { failures.admin++ }
        await sleep(100)
      }
    })(),
    ...[0, 1].map(async () => {
      while (running) {
        const started = performance.now()
        const response = await fetch(`${base_url}${REALTIME}?vnbr=${Math.random()}&vmon=202611`, { headers: { userToken: 'bench-token' } })
          .catch(() => null)
        await response?.arrayBuffer()
        if (response?.status === 200) realtime.push(performance.now() - started); else failures.realtime++
        await sleep(50)
      }
    }),
    (async () => {
      while (running) {
        try { walPeak = Math.max(walPeak, statSync(`${dbFile}-wal`).size) } catch {}
        await sleep(50)
      }
    })(),
  ]
  return async () => {
    running = false
    await Promise.all(loops)
    const pct = (values, p) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p / 100) - 1)]) : null }
    return { admin: { n: admins.length, p50: pct(admins, 50), p95: pct(admins, 95), p99: pct(admins, 99), max: pct(admins, 100), failed: failures.admin },
      realtime: { n: realtime.length, p50: pct(realtime, 50), p95: pct(realtime, 95), p99: pct(realtime, 99), failed: failures.realtime }, walPeak }
  }
}
async function measure(work) {
  child.kill('SIGUSR2')
  await sleep(200)
  const stop = load()
  const started = performance.now()
  const value = await work()
  const ms = Math.round(performance.now() - started)
  const observed = await stop()
  child.kill('SIGUSR2')
  await sleep(300)
  const process_ = JSON.parse(readFileSync(statsFile, 'utf8'))
  return { ms, value, ...observed, eventLoopMaxMs: Math.round(process_.maxMs), eventLoopP99Ms: Math.round(process_.p99Ms), rssPeak: process_.rssPeak }
}
const put = async filters => {
  const api = await admin('/admin/apis/28')
  await admin('/admin/apis/28', { method: 'PUT', body: JSON.stringify({ ...api, filters, version: api.version, projectVersion: api.projectVersion }) })
}

const result = { label, schema, scenario }
const FOUR = ['f_low', 'f_mid', 'f_high', 'f_null']
// Work the service starts with (the 2.3.1 index of the old snapshot after the filter change in prepare.ts) is not measured.
result.startupIndexMs = Math.round(await until(() => indexed(FOUR) && idle()))

if (scenario === 'standard') {
  const sync = await measure(() => admin('/admin/apis/28/sync', { method: 'POST' }))
  result.sync = { ...sync, value: undefined, count: sync.value.count }
  if (modern) result.sync.stats = read(db => JSON.parse(db.prepare('SELECT stats FROM sync_log WHERE api_id = 28 ORDER BY id DESC LIMIT 1').get().stats))
  result.syncCleanupMs = Math.round(await until(idle))
  result.consistency = consistency()
  // Adding a fifth filter (an integer field).
  const adding = await measure(async () => { await put([...FOUR, 'id']); await until(() => indexed([...FOUR, 'id'])) })
  result.addFilter = { ...adding, value: undefined }
  result.addFilterCleanupMs = Math.round(await until(idle))
  // From no filters to four, as when filters are first configured on a snapshot.
  await put([])
  await until(() => indexed([]) && idle())
  const building = await measure(async () => { await put(FOUR); await until(() => indexed(FOUR)) })
  result.fourFilters = { ...building, value: undefined }
  result.fourFiltersCleanupMs = Math.round(await until(idle))
  result.indexConsistency = consistency()
}

if (scenario === 'idle') {
  // The same load with nothing else running: the baseline of the call latencies.
  result.idle = await measure(() => sleep(15_000))
}

if (scenario === 'sync') {
  const sync = await measure(() => admin('/admin/apis/28/sync', { method: 'POST' }))
  result.sync = { ...sync, value: undefined, count: sync.value.count }
  if (modern) result.sync.stats = read(db => JSON.parse(db.prepare('SELECT stats FROM sync_log WHERE api_id = 28 ORDER BY id DESC LIMIT 1').get().stats))
}

if (scenario === 'wide') {
  // 100,000 rows of about 1.5 KB.
  const api = await admin('/admin/apis/28')
  await admin('/admin/apis/28', { method: 'PUT', body: JSON.stringify({ ...api, sql: 'SELECT * FROM bench_wide', version: api.version, projectVersion: api.projectVersion }) })
  await until(idle)
  const sync = await measure(() => admin('/admin/apis/28/sync', { method: 'POST' }))
  result.wide = { ...sync, value: undefined, count: sync.value.count }
  if (modern) result.wide.stats = read(db => JSON.parse(db.prepare('SELECT stats FROM sync_log WHERE api_id = 28 ORDER BY id DESC LIMIT 1').get().stats))
  result.wideCleanupMs = Math.round(await until(idle))
  result.consistency = consistency()
}

if (scenario === 'concurrent') {
  // Two 200k-row snapshots at once: API 28 and a copy of it in another tenant's API 1 slot is not available, so API 1
  // (default tenant) is pointed at the wide table.
  const api1 = await admin('/admin/apis/1', {}, 'default')
  await admin('/admin/apis/1', { method: 'PUT', body: JSON.stringify({ ...api1, sql: 'SELECT * FROM bench_wide', datasourceId: api1.datasourceId,
    keyFields: ['id'], fields: [{ name: 'f_low', type: 'string' }], filters: ['f_low'], maxRows: 1_000_000, version: api1.version, projectVersion: api1.projectVersion }) }, 'default')
    .catch(error => { result.api1Error = error.message })
  const both = await measure(() => Promise.all([admin('/admin/apis/28/sync', { method: 'POST' }), admin('/admin/apis/1/sync', { method: 'POST' }, 'default')]))
  result.concurrent = { ...both, value: both.value.map(value => value.count) }
  result.concurrentCleanupMs = Math.round(await until(() => idle() && read(db => db.prepare('SELECT count(DISTINCT generation) AS n FROM api_row WHERE api_id = 1').get().n <= 1)))
  result.consistency = consistency()
}

if (scenario === 'busy') {
  // A sync while an online backup, the compression of older call details and a log cleanup run, with a long reader.
  const reader = new DatabaseSync(dbFile, { readOnly: true })
  const run = await measure(async () => {
    await admin('/admin/backups', { method: 'POST', body: JSON.stringify({ check: 'quick' }) }, 'default')
    await admin('/admin/log-settings/compression/start', { method: 'POST' }, 'default')
    await admin('/admin/log-settings/cleanup', { method: 'POST' }, 'default')
    // A reader that keeps its snapshot for 20 s: the log cannot be copied back past it meanwhile.
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM api_row').get()
    setTimeout(() => reader.exec('COMMIT'), 20_000)
    const count = (await admin('/admin/apis/28/sync', { method: 'POST' })).count
    return count
  })
  result.busy = { ...run }
  result.busy.syncStats = read(db => JSON.parse(db.prepare('SELECT stats FROM sync_log WHERE api_id = 28 ORDER BY id DESC LIMIT 1').get().stats))
  await until(() => read(db => db.prepare("SELECT count(*) AS n FROM db_backup WHERE status = 'RUNNING'").get().n === 0))
  await until(() => read(db => db.prepare("SELECT status FROM background_job WHERE name = 'compress'").get()?.status === 'DONE'))
  result.busy.backup = read(db => db.prepare('SELECT status, check_result, db_bytes, archive_bytes FROM db_backup ORDER BY id DESC LIMIT 1').get())
  result.busy.compression = read(db => db.prepare("SELECT processed, bytes_before, bytes_after, started_at, updated_at FROM background_job WHERE name = 'compress'").get())
  result.busy.consistency = consistency()
}

await until(idle)
child.kill('SIGTERM')
await new Promise(resolve => child.once('exit', resolve))
identity.kill()
;(await import('node:fs')).writeFileSync(join(dir, 'server.log'), output)
result.dbBytes = statSync(dbFile).size + (existsSync(`${dbFile}-wal`) ? statSync(`${dbFile}-wal`).size : 0)
result.freePages = read(db => db.prepare('PRAGMA freelist_count').get().freelist_count * 4096)
// Each run copies the 1.1 GB database (and a backup may add more): only the server log is kept.
;(await import('node:fs')).copyFileSync(join(dir, 'server.log'), join(BENCH, 'logs', `${label}.log`))
rmSync(dir, { recursive: true, force: true })
console.log(JSON.stringify(result))
