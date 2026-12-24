import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LogMaintenance, LogSettings } from '../server/retention.ts'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { Auth } from '../server/auth.ts'
import { decrypt, encrypt, loadConfig } from '../server/config.ts'
import { openDb, transaction } from '../server/db.ts'
import { HttpError } from '../server/errors.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-hardening-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-admin-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), auth = new Auth(db, config), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  return { dir, config, db, auth, sources, apis, async close() {
    apis.stopSchedules(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  } }
}
const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected

test('parallel wrong passwords each count towards the login limit', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    const attempts = await Promise.allSettled(Array.from({ length: 30 }, () => f.auth.login('admin', 'wrong-password', 'client-a')))
    const limited = attempts.filter(result => result.status === 'rejected' && (result.reason as HttpError).status === 429)
    assert.equal(attempts.length - limited.length, 10, 'only ten guesses reach the password check')
    await assert.rejects(f.auth.login('admin', 'synthetic-admin-password', 'client-a'), status(429))
    assert.ok(await f.auth.login('admin', 'synthetic-admin-password', 'client-b'))
  } finally { await f.close() }
})

test('TRUST_PROXY accepts true, false or a proxy count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-proxy-'))
  try {
    const trust = (value?: string) => loadConfig({ DATA_DIR: dir, TRUST_PROXY: value }).trustProxy
    assert.equal(trust(), 0)
    assert.equal(trust('false'), 0)
    assert.equal(trust('0'), 0)
    assert.equal(trust('true'), 1)
    assert.equal(trust('2'), 2)
    assert.throws(() => trust('yes'), /TRUST_PROXY/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('decryption requires the full authentication tag', () => {
  const key = Buffer.alloc(32, 1)
  const sealed = Buffer.from(encrypt(key, 'secret'), 'base64')
  assert.equal(decrypt(key, sealed.toString('base64')), 'secret')
  assert.throws(() => decrypt(key, sealed.subarray(0, 20).toString('base64')))
})

test('a database from a newer release is refused instead of opened', () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-schema-'))
  try {
    const file = join(dir, 'databridge.db')
    openDb(file).close()
    const raw = new DatabaseSync(file)
    const { user_version: current } = raw.prepare('PRAGMA user_version').get() as { user_version: number }
    raw.exec(`PRAGMA user_version = ${current + 1}`)
    raw.close()
    assert.throws(() => openDb(file), /newer than this build supports/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('directory sync history is pruned with the log retention but pending candidates stay', async () => {
  const f = fixture()
  try {
    const insert = f.db.prepare(`INSERT INTO directory_sync (started_at, trigger, status, config_version, source_version, baseline_version)
      VALUES (?, 'MANUAL', ?, 1, 1, 0)`)
    const old = '2020-01-01T00:00:00.000Z', recent = new Date().toISOString()
    for (const [at, state] of [[old, 'SUCCESS'], [old, 'FAILED'], [old, 'PENDING'], [recent, 'SUCCESS']]) insert.run(at, state)
    await new LogMaintenance(f.db, (s => (s.ensure({ logRetentionDays: 30, auditRetentionDays: 365 } as never), s))(new LogSettings(f.db))).cleanup('MANUAL')
    const left = f.db.prepare('SELECT started_at AS at, status FROM directory_sync ORDER BY id').all()
    assert.deepEqual(left.map(row => ({ ...row })), [{ at: old, status: 'PENDING' }, { at: recent, status: 'SUCCESS' }])
  } finally { await f.close() }
})

test('signing in to one account does not reset the failed attempts at another', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    f.db.prepare("INSERT INTO admin (username, password_hash, created_at, updated_at) SELECT 'bob', password_hash, created_at, updated_at FROM admin").run()
    for (let i = 0; i < 9; i++) await assert.rejects(f.auth.login('admin', 'wrong-password', 'client'), status(401))
    await assert.rejects(f.auth.login('bob', 'wrong-password', 'other'), status(401))
    assert.ok(await f.auth.login('bob', 'synthetic-admin-password', 'client'))
    await assert.rejects(f.auth.login('admin', 'wrong-password', 'client'), status(401))
    await assert.rejects(f.auth.login('admin', 'synthetic-admin-password', 'client'), status(429))
  } finally { await f.close() }
})

test('a sign-in whose password is changed while it is checked gives no session', async () => {
  const f = fixture()
  try {
    await f.auth.bootstrap()
    const login = f.auth.login('admin', 'synthetic-admin-password', 'client')
    f.db.prepare("UPDATE admin SET password_hash = 'changed'").run()
    await assert.rejects(login, status(401))
  } finally { await f.close() }
})

test('a data source sends its saved password only to the server it was entered for', async () => {
  const f = fixture()
  try {
    const input = { name: 'HR', host: 'hr.example.invalid', port: 5432, database: 'hr', username: 'reader', password: 'synthetic-password', enabled: true }
    const source = f.sources.save(DEFAULT_TENANT, undefined, input)
    const change = (changes: Record<string, unknown>) => f.sources.save(DEFAULT_TENANT, source.id,
      { ...input, password: '', version: f.sources.get(DEFAULT_TENANT, source.id).version, ...changes } as never)
    assert.throws(() => change({ host: 'elsewhere.example.invalid' }), /重新填写密码/)
    assert.throws(() => change({ port: 5433 }), /重新填写密码/)
    assert.equal(change({ name: 'HR 主库', host: 'HR.example.invalid', database: 'hr2' }).database, 'hr2')
    assert.equal(change({ host: 'elsewhere.example.invalid', password: 'synthetic-password' }).host, 'elsewhere.example.invalid')
  } finally { await f.close() }
})

test('a transaction SQLite has rolled back by itself reports the error that made it, and the next one works', async () => {
  const f = fixture()
  try {
    f.db.exec('CREATE TABLE filler (data BLOB)')
    // As it does for some full disks and I/O errors.
    assert.throws(() => transaction(f.db, () => { f.db.exec("INSERT INTO filler VALUES (1)"); f.db.exec('ROLLBACK'); throw new Error('database or disk is full') }), /disk is full/)
    transaction(f.db, () => f.db.exec('INSERT INTO filler VALUES (2)'))
    assert.throws(() => transaction(f.db, () => { f.db.exec('INSERT INTO filler VALUES (3)'); throw new Error('refused') }), /refused/)
    assert.deepEqual(f.db.prepare('SELECT data FROM filler').all().map(row => row.data), [2])
  } finally { await f.close() }
})

test('work in the background survives a disk that is full when it records how it went', async t => {
  const f = fixture()
  const errors = t.mock.method(console, 'error', () => {})
  const settings = new LogSettings(f.db)
  settings.ensure(f.config)
  const maintenance = new LogMaintenance(f.db, settings)
  try {
    f.db.exec("CREATE TRIGGER full BEFORE INSERT ON background_job BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END")
    await maintenance.cleanup('MANUAL')
    assert.ok(errors.mock.calls.some(call => /Recording the log cleanup failed/.test(String(call.arguments[0]))))
    f.db.exec('DROP TRIGGER full')
    await maintenance.cleanup('MANUAL')
    assert.equal(f.db.prepare("SELECT status FROM background_job WHERE name = 'cleanup'").get()!.status, 'DONE')
  } finally { await maintenance.close(); await f.close() }
})
