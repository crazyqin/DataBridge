import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { encrypt } from '../../../server/config.ts'
const key = Buffer.from(readFileSync(process.argv[2], 'utf8').trim(), 'base64')
for (const file of process.argv.slice(3)) {
  const db = new DatabaseSync(file)
  db.prepare("UPDATE datasource SET host = '127.0.0.1', port = 55432, database = 'wjrepro', username = 'postgres', password = ?, ssl = 'disable'").run(encrypt(key, 'x'))
  console.log(file, db.prepare('SELECT id, tenant_id FROM datasource').all().length, db.prepare('SELECT datasource_id FROM api WHERE id = 1').get())
  db.close()
}
