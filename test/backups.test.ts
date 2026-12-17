import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const run = async () => {
      await backups.start('quick', 'admin')
      for (let i = 0; i < 500 && backups.list()[0].status === 'RUNNING'; i++) await new Promise(resolve => setTimeout(resolve, 20))
      return backups.list()[0]
    }
    for (let i = 0; i < 4; i++) assert.equal((await run()).status, 'READY')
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
