import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDb } from '../server/db.ts'
import { undoTenants } from './legacy.ts'

test('an upgrade first copies the database to backups, keeping the newest five', () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-'))
  try {
    const file = join(dir, 'databridge.db')
    const db = openDb(file)
    db.prepare("INSERT INTO admin (username, password_hash, created_at, updated_at) VALUES ('kept', 'x', 'now', 'now')").run()
    undoTenants(db)
    db.close()
    // Older backups beyond the limit are removed; unrelated files are left alone.
    mkdirSync(join(dir, 'backups'))
    for (let day = 1; day <= 6; day++) writeFileSync(join(dir, 'backups', `databridge-2026010${day}T000000000-schema13.db`), '')
    // The only copy an older release could open stays, however many newer ones there are.
    writeFileSync(join(dir, 'backups', 'databridge-20251201T000000000-schema12.db'), '')
    writeFileSync(join(dir, 'backups', 'notes.txt'), '')

    openDb(file).close()
    const names = readdirSync(join(dir, 'backups')).sort()
    assert.equal(names.length, 7)
    assert.ok(names.includes('notes.txt'))
    assert.ok(names.includes('databridge-20251201T000000000-schema12.db'))
    assert.ok(!names.includes('databridge-20260101T000000000-schema13.db') && !names.includes('databridge-20260102T000000000-schema13.db'))
    const copy = names.find(name => /^databridge-\d{8}T\d{9}-schema13\.db$/.test(name) && !name.startsWith('databridge-202601'))!
    const backup = new DatabaseSync(join(dir, 'backups', copy), { readOnly: true })
    assert.equal((backup.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13)
    assert.equal(backup.prepare('SELECT username FROM admin').get()!.username, 'kept')
    backup.close()

    // Opening an up-to-date database copies nothing.
    openDb(file).close()
    assert.equal(readdirSync(join(dir, 'backups')).length, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('databases from before 1.10.0 are refused with the way to upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-old-'))
  try {
    const file = join(dir, 'old.db')
    const old = new DatabaseSync(file)
    old.exec('CREATE TABLE admin (username TEXT PRIMARY KEY); PRAGMA user_version = 12;')
    old.close()
    assert.throws(() => openDb(file), /before 1\.10\.0; upgrade to 1\.12\.0 first/)
    assert.equal(existsSync(join(dir, 'backups')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an upgrade that cannot be backed up leaves the database as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-nobackup-'))
  try {
    const file = join(dir, 'databridge.db')
    const db = openDb(file)
    undoTenants(db)
    db.close()
    writeFileSync(join(dir, 'backups'), 'a file where the backups directory should be')
    assert.throws(() => openDb(file), /could not back up .* so it was left unchanged/)
    const unchanged = new DatabaseSync(file, { readOnly: true })
    assert.equal((unchanged.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13)
    unchanged.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const SCRIPT = fileURLToPath(new URL('../scripts/backup.sh', import.meta.url))
test('scripts/backup.sh starts the container again when the terminal goes away', { skip: !existsSync(SCRIPT) && 'the scripts are not in the image build' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-backup-script-'))
  try {
    const log = join(dir, 'log')
    writeFileSync(log, '')
    writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$1 $*" in
  *'{{.Name}}'*) echo /databridge ;;
  *State.Running*) echo true ;;
  *Config.Env*) echo DATA_DIR=/data ;;
  *Mounts*) echo volume data ;;
  *inspect*) echo image ;;
  run*) echo run >> ${log}; sleep 0.5 ;;
  *) echo $1 >> ${log} ;;
esac
`, { mode: 0o755 })
    for (const signal of ['SIGHUP', 'SIGTERM'] as const) {
      writeFileSync(log, '')
      const script = spawn('sh', [SCRIPT, 'databridge', join(dir, 'out')], { env: { ...process.env, DOCKER: join(dir, 'docker') }, stdio: 'ignore' })
      const ended = once(script, 'exit')
      for (let i = 0; i < 500 && !readFileSync(log, 'utf8').includes('run'); i++) await new Promise(resolve => setTimeout(resolve, 10))
      script.kill(signal)
      assert.deepEqual(await ended, [1, null], signal)
      assert.equal(readFileSync(log, 'utf8'), 'stop\nrun\nstart\n', signal)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
