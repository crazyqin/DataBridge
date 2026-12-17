// Turns a copy of the production backup (schema 20) into the benchmark base: data sources point at the local
// PostgreSQL, the identity service at a local mock, API 28 syncs the 200k-row benchmark table with 4 filters,
// API 27 runs a trivial realtime query, schedules cannot fire during a run, and the platform admin's password is known.
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword } from '../../../server/auth.ts'
import { decrypt, encrypt } from '../../../server/config.ts'
const [file, keyFile] = process.argv.slice(2)
const key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64')
const db = new DatabaseSync(file)
db.exec('PRAGMA foreign_keys = OFF')
const connection = db.prepare('SELECT config FROM connection WHERE id = 2').get() as { config: string }
const auth = JSON.parse(decrypt(key, connection.config))
db.prepare('UPDATE connection SET config = ? WHERE id = 2').run(encrypt(key, JSON.stringify({ ...auth, url: 'http://127.0.0.1:18700/identity' })))
db.prepare("UPDATE datasource SET host = '127.0.0.1', port = 55432, database = 'wjrepro', username = 'postgres', password = ?, ssl = 'disable' WHERE id IN (3, 4)")
  .run(encrypt(key, 'x'))
db.prepare("UPDATE api SET sql_text = 'SELECT :vnbr AS vnbr, :vmon AS vmon, 1 AS n', path = '/open/bench/realtime', enabled = 1 WHERE id = 27").run()
const fields = [{ name: 'id', type: 'integer', required: false }, ...['f_low', 'f_mid', 'f_high', 'f_null'].map(name => ({ name, type: 'string', required: false }))]
db.prepare(`UPDATE api SET sql_text = 'SELECT * FROM bench_rows', fields = ?, filters = ?, key_fields = '["id"]', max_rows = 1000000, timeout_seconds = 120
  WHERE id = 28`).run(JSON.stringify(fields), JSON.stringify(['f_low', 'f_mid', 'f_high', 'f_null']))
// Schedules that could fire during a run: snapshot crons on 1 January at 03:00, the staff directory not scheduled.
db.exec("UPDATE api SET cron = '0 0 3 1 1 *' WHERE mode = 'SNAPSHOT'")
for (const row of db.prepare('SELECT tenant_id, config FROM staff_directory').all() as { tenant_id: number; config: string }[]) {
  db.prepare('UPDATE staff_directory SET config = ? WHERE tenant_id = ?').run(encrypt(key, JSON.stringify({ ...JSON.parse(decrypt(key, row.config)), scheduled: false })), row.tenant_id)
}
db.prepare("UPDATE admin SET password_hash = ? WHERE username = 'admin'").run(await hashPassword('bench-pass-2026'))
console.log(db.prepare("SELECT username, platform_admin FROM admin WHERE username = 'admin'").get(), db.prepare('PRAGMA user_version').get())
db.close()
