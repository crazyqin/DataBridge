import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Checkpointer, writePause, type CheckpointOptions, type WriteStats } from '../server/checkpoint.ts'
import { openDb, transaction, type Db } from '../server/db.ts'

const pragma = (db: DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]
const KiB = 1024, MiB = 1024 * KiB
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url)

async function until(condition: () => boolean, label: string) {
  for (const started = Date.now(); !condition();) {
    if (Date.now() - started > 10_000) throw new Error(`timed out waiting until ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function withDb(options: CheckpointOptions, run: (db: Db, checkpointer: Checkpointer, file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-checkpoint-'))
  const file = join(dir, 'databridge.db')
  const db = openDb(file)
  db.exec('CREATE TABLE filler (data TEXT NOT NULL)')
  const checkpointer = new Checkpointer(db, file, options)
  try {
    await run(db, checkpointer, file)
  } finally {
    await checkpointer.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Writes rounds transactions of about 400 KB, pausing between them as large writes do. */
async function largeWrite(db: Db, rounds: number, stats?: WriteStats, each?: () => void) {
  const insert = db.prepare('INSERT INTO filler (data) VALUES (?)')
  for (let round = 0; round < rounds; round++) {
    transaction(db, () => {
      for (let i = 0; i < 200; i++) insert.run('y'.repeat(2000))
    })
    each?.()
    await writePause(db, stats)
  }
}

test('the log is copied back on a thread of its own, alongside a large write and without idle waits', async () => {
  // A thread that only checked the log every minute would make each transaction wait that long: writes wake it.
  await withDb({ idleMs: 60_000 }, async (db, checkpointer, file) => {
    // Commits no longer checkpoint on the main thread; the thread copies the pages into the database file.
    assert.equal(pragma(db, 'wal_autocheckpoint'), 0)
    const stats: WriteStats = { waitMs: 0, walPeakBytes: 0 }
    let largest = 0
    const started = performance.now()
    // 24 MB, one transaction behind the copying; past 16 MiB the write waits for a full copy, and the log starts over.
    await largeWrite(db, 60, stats, () => { largest = Math.max(largest, statSync(`${file}-wal`).size) })
    const elapsed = performance.now() - started
    assert.ok(largest < 20 * MiB, `the log grew to ${largest} bytes`)
    assert.ok(stats.walPeakBytes < 20 * MiB, `peak ${stats.walPeakBytes}`)
    assert.ok(stats.waitMs < elapsed && elapsed < 30_000, `waited ${stats.waitMs} ms of ${elapsed} ms`)
    await until(() => checkpointer.wal().pendingBytes === 0 && statSync(file).size > 20 * MiB, 'the thread copied the large write')
    assert.ok(checkpointer.status.passes > 0 && checkpointer.status.state === 'running')
  })
})

test('the -shm file tells how much of the log is not yet copied back', async () => {
  await withDb({ idleMs: 60_000 }, async (db, checkpointer, file) => {
    const reader = new DatabaseSync(file)
    db.prepare('INSERT INTO filler (data) VALUES (?)').run('x'.repeat(100 * KiB))
    const wal = checkpointer.wal()
    const { log, checkpointed } = reader.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { log: number; checkpointed: number }
    assert.equal(wal.logBytes, log * 4096)
    assert.ok(wal.pendingBytes > 0)
    assert.deepEqual([checkpointer.wal().logBytes, checkpointer.wal().pendingBytes], [log * 4096, (log - checkpointed) * 4096])
    reader.close()
  })
})

test('a reader that holds the log back slows a large write down without stopping it; then the log starts over', async () => {
  const limits = { paced: 1 * MiB, slowed: 4 * MiB, paused: 64 * MiB }
  await withDb({ limits, waits: { paced: 20, slowed: 100 } }, async (db, checkpointer, file) => {
    const reader = new DatabaseSync(file, { readOnly: true })
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM filler').get()
    const stats: WriteStats = { waitMs: 0, walPeakBytes: 0 }
    await largeWrite(db, 20, stats)
    // 8 MB went into the log, which could not start over while the reader kept its snapshot.
    assert.ok(checkpointer.wal().logBytes > 7 * MiB)
    assert.ok(stats.waitMs > 20 * 15, `waited ${stats.waitMs} ms`)
    assert.ok(checkpointer.status.warnings > 0)
    // Passes that cannot copy anything are not asked for one after the other while the writes wait.
    assert.ok(checkpointer.status.passes < stats.waitMs / 100 + 60, `${checkpointer.status.passes} passes in ${stats.waitMs} ms of waiting`)
    reader.exec('COMMIT')
    reader.close()
    // The writes go on and get the log copied back; once it all is, the next commit starts the log over. Copying the
    // 8 MB can take longer than these writes' short waits on a slow disk, so the test waits for it rather than a time.
    await largeWrite(db, 3)
    await until(() => checkpointer.wal().pendingBytes === 0, 'the log was copied back')
    await largeWrite(db, 1)
    assert.ok(checkpointer.wal().logBytes < 2 * MiB, `the log holds ${checkpointer.wal().logBytes} bytes`)
  })
})

test('a large write that cannot get the log copied back for too long fails instead of waiting for ever', async () => {
  const limits = { paced: 256 * KiB, slowed: 512 * KiB, paused: 1 * MiB }
  await withDb({ limits, waits: { paced: 50, slowed: 100 }, maxPauseMs: 300 }, async (db, _checkpointer, file) => {
    const reader = new DatabaseSync(file, { readOnly: true })
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM filler').get()
    const started = performance.now()
    await assert.rejects(largeWrite(db, 10), /长时间无法回写/)
    assert.ok(performance.now() - started < 5000)
    reader.exec('COMMIT')
    reader.close()
  })
})

test('large writes pause while the disk is nearly full and fail after a while', async () => {
  await withDb({ minFreeBytes: Number.MAX_SAFE_INTEGER, maxPauseMs: 200 }, async db => {
    await assert.rejects(largeWrite(db, 1), (error: { status: number }) => error.status === 507)
  })
})

test('a checkpoint thread that exits lets a waiting write go at once, commits checkpoint, and restarts are limited', async () => {
  const limits = { paced: 64 * KiB, slowed: 64 * MiB, paused: 256 * MiB }
  await withDb({ workerUrl: fixture('checkpoint-crash-worker.ts'), limits, waits: { paced: 60_000, slowed: 60_000 },
    restartDelayMs: 50, maxRestarts: 2 }, async (db, checkpointer) => {
    const started = performance.now()
    await largeWrite(db, 1)
    // The write waited for a pass; the thread died instead of answering, and the write went on.
    assert.ok(performance.now() - started < 2000)
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
    assert.equal(checkpointer.status.state, 'restarting')
    for (let restart = 1; restart <= 2; restart++) {
      await until(() => checkpointer.status.restarts === restart && checkpointer.active, `restart ${restart}`)
      assert.equal(pragma(db, 'wal_autocheckpoint'), 0)
      await largeWrite(db, 1)
    }
    // A third failure within the hour: commits keep checkpointing until the service restarts.
    assert.equal(checkpointer.status.state, 'fallback')
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(checkpointer.status.restarts, 2)
    await largeWrite(db, 3)
  })
})

test('a checkpoint thread that stops answering is given up after a while', async () => {
  const limits = { paced: 64 * KiB, slowed: 64 * MiB, paused: 256 * MiB }
  await withDb({ workerUrl: fixture('checkpoint-hang-worker.ts'), limits, waits: { paced: 60_000, slowed: 60_000 },
    stallMs: 300, maxRestarts: 0 }, async (db, checkpointer) => {
    const started = performance.now()
    await largeWrite(db, 1)
    const waited = performance.now() - started
    assert.ok(waited >= 250 && waited < 3000, `waited ${waited} ms`)
    assert.equal(checkpointer.status.state, 'fallback')
    assert.match(checkpointer.status.lastError!, /did not respond/)
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
  })
})

test('stopping the thread lets waiting writes go and puts checkpoints back on commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-checkpoint-'))
  const file = join(dir, 'databridge.db')
  const db = openDb(file)
  try {
    db.exec('CREATE TABLE filler (data TEXT NOT NULL)')
    const checkpointer = new Checkpointer(db, file, { workerUrl: fixture('checkpoint-hang-worker.ts'),
      limits: { paced: 64 * KiB, slowed: 64 * MiB, paused: 256 * MiB }, waits: { paced: 60_000, slowed: 60_000 } })
    const writing = largeWrite(db, 1)
    await until(() => checkpointer.status.waiting === 1, 'the write waits')
    await checkpointer.stop()
    await writing
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
    // Without a thread, large writes do not wait.
    await largeWrite(db, 2)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const PG_URL = process.env.TEST_PG_URL

/** A snapshot API over generate_series in TEST_PG_URL, with the given checkpoint thread. */
async function withSnapshot(options: CheckpointOptions, run: (context: {
  apis: import('../server/apis.ts').Apis; db: Db; checkpointer: Checkpointer; id: number; rows: () => number
}) => Promise<void>) {
  const { Apis } = await import('../server/apis.ts')
  const { loadConfig } = await import('../server/config.ts')
  const { Sources } = await import('../server/sources.ts')
  const { DEFAULT_TENANT } = await import('../server/tenants.ts')
  const dir = mkdtempSync(join(tmpdir(), 'databridge-checkpoint-sync-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile)
  const sources = new Sources(db, config)
  const apis = new Apis(db, sources, config)
  const url = new URL(PG_URL!)
  const source = sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
  const api = apis.save(DEFAULT_TENANT, undefined, {
    name: 'sync', code: 'sync', path: '/open/sync', mode: 'SNAPSHOT', auth: 'PUBLIC', enabled: true, datasourceId: source.id,
    sql: "SELECT g AS id, repeat('x', 300) AS padding, g % 7 AS bucket FROM generate_series(1, 5000) g", keyFields: ['id'],
    cron: '0 0 3 * * *', maxRows: 100_000, fields: [{ name: 'bucket', type: 'integer' }], filters: ['bucket'],
  })
  const checkpointer = new Checkpointer(db, config.dbFile, options)
  const rows = () => Number(db.prepare(`SELECT count(*) AS n FROM api_row r JOIN api a ON a.id = r.api_id AND a.row_generation = r.generation
    WHERE a.id = ?`).get(api.id)!.n)
  try {
    await run({ apis, db, checkpointer, id: api.id, rows })
  } finally {
    apis.stopSchedules()
    await apis.close()
    await checkpointer.stop()
    await sources.closeAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a sync whose checkpoint thread dies while it waits finishes, and the next sync can start', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const limits = { paced: 64 * KiB, slowed: 64 * MiB, paused: 256 * MiB }
  await withSnapshot({ workerUrl: fixture('checkpoint-crash-worker.ts'), limits, waits: { paced: 60_000, slowed: 60_000 }, maxRestarts: 0 },
    async ({ apis, checkpointer, id, rows }) => {
      const { DEFAULT_TENANT } = await import('../server/tenants.ts')
      assert.deepEqual(await apis.sync(DEFAULT_TENANT, id), { count: 5000 })
      assert.equal(checkpointer.status.state, 'fallback')
      assert.equal(rows(), 5000)
      assert.equal(apis.get(DEFAULT_TENANT, id).syncStatus, 'SUCCESS')
      // Not stuck in 409 「该 API 正在同步」.
      assert.deepEqual(await apis.sync(DEFAULT_TENANT, id), { count: 5000 })
    })
})

test('a sync whose checkpoint thread hangs finishes after the stall timeout', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  const limits = { paced: 64 * KiB, slowed: 64 * MiB, paused: 256 * MiB }
  await withSnapshot({ workerUrl: fixture('checkpoint-hang-worker.ts'), limits, waits: { paced: 60_000, slowed: 60_000 }, stallMs: 300, maxRestarts: 0 },
    async ({ apis, id, rows }) => {
      const { DEFAULT_TENANT } = await import('../server/tenants.ts')
      assert.deepEqual(await apis.sync(DEFAULT_TENANT, id), { count: 5000 })
      assert.equal(rows(), 5000)
    })
})

test('a sync stopped by a full disk fails, keeps the previous snapshot and can run again', { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
  await withSnapshot({ maxPauseMs: 200 }, async ({ apis, db, checkpointer, id, rows }) => {
    const { DEFAULT_TENANT } = await import('../server/tenants.ts')
    assert.deepEqual(await apis.sync(DEFAULT_TENANT, id), { count: 5000 })
    // The disk fills up: the next sync stops at its first pause.
    Object.assign(checkpointer, { freeBytes: () => 0 })
    await assert.rejects(apis.sync(DEFAULT_TENANT, id), (error: { status: number }) => error.status === 507)
    assert.equal(rows(), 5000)
    const api = apis.get(DEFAULT_TENANT, id)
    assert.equal(api.syncStatus, 'FAILED')
    assert.match(api.syncError!, /磁盘剩余空间不足/)
    assert.equal(db.prepare("SELECT count(*) AS n FROM sync_log WHERE status = 'RUNNING'").get()!.n, 0)
    delete (checkpointer as { freeBytes?: unknown }).freeBytes
    assert.deepEqual(await apis.sync(DEFAULT_TENANT, id), { count: 5000 })
    // The partial generation of the failed sync is removed.
    await until(() => Number(db.prepare('SELECT count(DISTINCT generation) AS n FROM api_row WHERE api_id = ?').get(id)!.n) === 1, 'cleanup')
  })
})
