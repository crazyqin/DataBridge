import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { Backups } from '../server/backups.ts'
import { Checkpointer } from '../server/checkpoint.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

test('an online backup taken while calls are logged is a consistent, checked copy with its key, and can be downloaded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-online-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-backup-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
  const checkpointer = new Checkpointer(db, config.dbFile)
  const backups = new Backups(db, config)
  await backups.initialize()
  const app = createApp({ config, db, auth, sources, apis, logs, checkpointer, backups })
  const write = (i: number) => logs.write({ requestId: `r${i}`, tenantId: DEFAULT_TENANT, at: new Date().toISOString(), apiId: null, mode: null,
    elapsedMs: 1, rowCount: 0, ok: true, error: null, requestTrace: { method: 'GET', path: '/x', body: 'x'.repeat(4000) } as never })
  let writer: NodeJS.Timeout | undefined
  try {
    await auth.bootstrap()
    const token = await auth.login('admin', 'synthetic-backup-password', 'test')
    const headers = { Cookie: `databridge_session=${token}`, 'X-Requested-With': 'DataBridge', 'Content-Type': 'application/json' }
    for (let i = 0; i < 3000; i++) write(i)
    // Calls go on being logged during the backup.
    let written = 3000
    writer = setInterval(() => { for (let k = 0; k < 20; k++) write(written++) }, 2)
    const started = await app.request('/admin/backups', { method: 'POST', headers, body: JSON.stringify({ check: 'full' }) })
    assert.equal(started.status, 202)
    assert.equal((await app.request('/admin/backups', { method: 'POST', headers, body: '{}' })).status, 409)
    let list = await (await app.request('/admin/backups', { headers })).json()
    for (let i = 0; i < 500 && list[0].status === 'RUNNING'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      list = await (await app.request('/admin/backups', { headers })).json()
    }
    clearInterval(writer)
    const backup = list[0]
    assert.deepEqual([backup.status, backup.check, backup.checkResult, backup.checkOk], ['READY', 'full', 'ok', true])
    assert.ok(backup.dbBytes > 100_000 && backup.archiveBytes > 0 && /^[0-9a-f]{64}$/.test(backup.dbSha256))

    const download = await app.request(`/admin/backups/${backup.id}/download`, { headers })
    assert.equal(download.status, 200)
    const archive = Buffer.from(await download.arrayBuffer())
    assert.equal(createHash('sha256').update(archive).digest('hex'), backup.archiveSha256)
    const out = join(dir, 'restore')
    mkdirSync(out)
    writeFileSync(join(out, 'backup.tar.gz'), archive)
    execFileSync('tar', ['-xzf', 'backup.tar.gz'], { cwd: out })
    assert.deepEqual(readdirSync(out).sort(), ['RESTORE.txt', 'backup.tar.gz', 'databridge.db', 'manifest.json', 'secret.key'])
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    assert.equal(createHash('sha256').update(readFileSync(join(out, 'databridge.db'))).digest('hex'), manifest.files['databridge.db'].sha256)
    assert.equal(manifest.files['databridge.db'].sha256, backup.dbSha256)
    assert.equal(Buffer.from(readFileSync(join(out, 'secret.key'), 'utf8').trim(), 'base64').toString('hex'), config.secretKey.toString('hex'))
    const copy = new DatabaseSync(join(out, 'databridge.db'), { readOnly: true })
    assert.equal(copy.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
    const copied = Number(copy.prepare('SELECT count(*) AS n FROM request_log').get()!.n)
    // Every call up to the snapshot, each with its details: never a call without the details written with it.
    assert.ok(copied >= 3000 && copied <= written, `${copied} of ${written}`)
    assert.equal(Number(copy.prepare('SELECT count(*) AS n FROM request_detail_log').get()!.n), copied)
    copy.close()
    // No WAL or SHM file is in the archive, and nothing partial is left behind.
    assert.deepEqual(readdirSync(join(dir, 'backups', 'online')), [backup.filename])
  } finally {
    clearInterval(writer)
    apis.stopSchedules(); await apis.close(); await checkpointer.stop(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  }
})

test('a backup that fails or is interrupted by a restart leaves no files, and only the newest three are kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-fail-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile)
  try {
    // A file that is not a database: the worker fails, the record says why, and no file is left.
    writeFileSync(join(dir, 'garbage.db'), 'not a database'.repeat(1000))
    const broken = new Backups(db, { ...config, dbFile: join(dir, 'garbage.db') } as never)
    await broken.initialize()
    await broken.start('quick', 'admin')
    for (let i = 0; i < 500 && broken.list()[0].status === 'RUNNING'; i++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(broken.list()[0].status, 'FAILED')
    assert.ok(broken.list()[0].error)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(readdirSync(join(dir, 'backups', 'online')), [])
    const backups = new Backups(db, config)
    await backups.initialize()
    for (let i = 0; i < 4; i++) assert.equal((await runOnce(backups)).status, 'READY')
    assert.equal(backups.list().filter(backup => backup.status === 'READY').length, 3)
    assert.equal(readdirSync(join(dir, 'backups', 'online')).length, 3)
    // A restart during a backup: the record fails and its partial directory goes.
    db.prepare("INSERT INTO db_backup (filename, status, stage, check_mode, created_at, created_by) VALUES ('x.tar.gz', 'RUNNING', 'copy', 'quick', 'now', 'admin')").run()
    mkdirSync(join(dir, 'backups', 'online', '.x.tar.gz.partial'))
    await new Backups(db, config).initialize()
    assert.equal(backups.list()[0].status, 'FAILED')
    assert.match(backups.list()[0].error!, /服务重启/)
    assert.equal(readdirSync(join(dir, 'backups', 'online')).length, 3)
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true })
  }
})

/** Backups with a stand-in worker (test/fixtures/backup-fake-worker.ts) behaving as mode says. */
async function withFakes(run: (context: { backups: Backups; dir: string; config: ReturnType<typeof loadConfig>; db: ReturnType<typeof openDb>
  as: (mode: string) => void }) => Promise<void>, timeoutMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-fake-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile)
  const backups = new Backups(db, config, { timeoutMs, workerUrl: new URL('./fixtures/backup-fake-worker.ts', import.meta.url) })
  await backups.initialize()
  const previous = process.env.BACKUP_FAKE
  try {
    await run({ backups, dir, config, db, as: mode => { process.env.BACKUP_FAKE = mode } })
  } finally {
    process.env.BACKUP_FAKE = previous
    await backups.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const runOnce = async (backups: Backups) => {
  await backups.start('quick', 'admin')
  for (let i = 0; i < 500 && backups.list()[0].status === 'RUNNING'; i++) await new Promise(resolve => setTimeout(resolve, 10))
  // end() runs after the worker exits; wait until the lock is free again.
  for (let i = 0; i < 500 && (backups as unknown as { busy: boolean }).busy; i++) await new Promise(resolve => setTimeout(resolve, 10))
  return backups.list()[0]
}

test('backups whose check fails are recorded as failed, keep no archive, and never push out a good backup', async () => {
  await withFakes(async ({ backups, dir, as }) => {
    as('good')
    const good = await runOnce(backups)
    assert.deepEqual([good.status, good.checkOk], ['READY', true])
    as('bad-check')
    for (let i = 0; i < 4; i++) {
      const bad = await runOnce(backups)
      assert.deepEqual([bad.status, bad.checkOk], ['FAILED', false])
      assert.match(bad.error!, /完整性检查未通过/)
      // The report, sizes and hashes stay for diagnosis.
      assert.match(bad.checkResult!, /btreeInitPage/)
      assert.equal(bad.dbSha256, 'a'.repeat(64))
      await assert.rejects(backups.download(bad.id), /尚未完成|不存在/)
    }
    // The only good backup is still there, with its archive.
    assert.deepEqual(backups.list().filter(backup => backup.status === 'READY').map(backup => backup.id), [good.id])
    assert.deepEqual(readdirSync(join(dir, 'backups', 'online')), [good.filename])
    // Good backups are the ones counted: the newest three stay.
    as('good')
    const ids = [good.id]
    for (let i = 0; i < 3; i++) ids.push((await runOnce(backups)).id)
    assert.deepEqual(backups.list().filter(backup => backup.status === 'READY').map(backup => backup.id), ids.slice(1).reverse())
    assert.equal(readdirSync(join(dir, 'backups', 'online')).length, 3)
  })
})

test('only one backup starts when two are asked for at once, and every way a backup ends frees the next', async () => {
  await withFakes(async ({ backups, dir, as }) => {
    as('hang')
    const results = await Promise.allSettled([backups.start('quick', 'a'), backups.start('quick', 'b')])
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
    assert.equal((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason.status, 409)
    assert.equal(backups.list().length, 1)
    // The hanging one times out (300 ms here); its files go and the next can start.
    for (let i = 0; i < 300 && (backups as unknown as { busy: boolean }).busy; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const timedOut = backups.list()[0]
    assert.equal(timedOut.status, 'FAILED')
    assert.match(timedOut.error!, /未完成，已停止/)
    // Only the hanging one is meant to time out: on a busy machine the others may need longer than that just to start.
    ;(backups as unknown as { options: { timeoutMs: number } }).options.timeoutMs = 60_000
    for (const [mode, reason] of [['crash', /备份未完成/], ['archive-error', /no space left/]] as const) {
      as(mode)
      const ended = await runOnce(backups)
      assert.equal(ended.status, 'FAILED', mode)
      assert.match(ended.error!, reason)
    }
    as('good')
    assert.equal((await runOnce(backups)).status, 'READY')
    assert.equal(readdirSync(join(dir, 'backups', 'online')).filter(name => name.endsWith('.partial')).length, 0)
  }, 300)
})

test('a backup that cannot start leaves no lock behind', async () => {
  await withFakes(async ({ config, db }) => {
    const broken = new Backups(db, { ...config, dbFile: join(config.dataDir, 'missing.db') })
    // Each attempt fails for its own reason, not with 409: the first one did not keep the lock.
    for (let i = 0; i < 2; i++) await assert.rejects(broken.start('quick', 'admin'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  })
})

test('after an older backup is restored, the backups made since are still there and listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-restore-'))
  const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') }), online = join(dir, 'backups', 'online')
  let db = openDb(config.dbFile)
  try {
    const before = new Backups(db, config)
    await before.initialize()
    const made: string[] = []
    for (let i = 0; i < 3; i++) made.push((await runOnce(before)).filename)
    const out = join(dir, 'restore')
    mkdirSync(out)
    execFileSync('tar', ['-xzf', join(online, made[0]), '-C', out])
    db.close()
    for (const suffix of ['-wal', '-shm']) rmSync(config.dbFile + suffix, { force: true })
    copyFileSync(join(out, 'databridge.db'), config.dbFile)
    writeFileSync(join(online, 'notes.txt'), 'kept by an operator')
    mkdirSync(join(online, `.${made[0]}.partial`))

    db = openDb(config.dbFile)
    const after = new Backups(db, config)
    await after.initialize()
    assert.deepEqual(readdirSync(online).sort(), [...made, 'notes.txt'].sort())
    const list = after.list()
    assert.deepEqual(list.map(backup => backup.filename).sort(), [...made].sort())
    assert.ok(list.every(backup => backup.status === 'READY' && backup.archiveBytes! > 0))
    // The next one takes the place of the oldest, as ever; an archive that is gone is not offered.
    rmSync(join(online, made[2]))
    await after.initialize()
    assert.match(after.list().find(backup => backup.filename === made[2])!.error!, /已不存在/)
    for (let i = 0; i < 2; i++) assert.equal((await runOnce(after)).status, 'READY')
    assert.equal(after.list().filter(backup => backup.status === 'READY').length, 3)
    assert.equal(readdirSync(online).filter(name => name.endsWith('.tar.gz')).length, 3)
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
