import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fdatasyncSync, openSync } from 'node:fs'
import { chmod, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { archiveFiles } from './export-archive.ts'

// Makes an online backup (see Backups): a consistent copy of the live database through SQLite's backup API, checked,
// archived with the key that decrypts its stored passwords.

interface Input { dbFile: string; directory: string; filename: string; secretKey: Uint8Array; check: 'quick' | 'full' }
const input = workerData as Input
const progress = (stage: string) => parentPort!.postMessage({ type: 'progress', stage })

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function main() {
  const copy = join(input.directory, 'databridge.db')
  progress('copy')
  const source = new DatabaseSync(input.dbFile, { readOnly: true })
  let snapshotAt: string
  try {
    // One read snapshot for the whole copy: other connections' commits meanwhile are not in it and do not restart it.
    // 4096 pages a step keeps the snapshot held as briefly as the copy allows.
    source.exec('PRAGMA busy_timeout = 5000; BEGIN;')
    source.prepare('SELECT count(*) FROM sqlite_schema').get()
    snapshotAt = new Date().toISOString()
    // The copy is written to disk as it goes: left to the kernel, a gigabyte of unwritten pages makes it hold up every
    // other writer, the service's commits included, while it catches up.
    const flush = setInterval(() => {
      try {
        const fd = openSync(copy, 'r+')
        try { fdatasyncSync(fd) } finally { closeSync(fd) }
      } catch { /* not created yet */ }
    }, 250)
    try {
      await backup(source, copy, { rate: 4096 })
    } finally { clearInterval(flush) }
  } finally { source.close() }
  await chmod(copy, 0o600)
  progress('check')
  const checked = new DatabaseSync(copy, { readOnly: true })
  let check: string, schemaVersion: number
  try {
    const rows = checked.prepare(input.check === 'full' ? 'PRAGMA integrity_check(20)' : 'PRAGMA quick_check(20)').all() as Record<string, string>[]
    check = rows.map(row => Object.values(row)[0]).join('\n')
    schemaVersion = Number((checked.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  } finally { checked.close() }
  const dbBytes = (await stat(copy)).size
  const dbSha256 = await sha256(copy)
  const app = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const manifest = { format: 'databridge-backup', formatVersion: 1, appVersion: app.version, schemaVersion, snapshotAt,
    check: { mode: input.check, result: check }, files: { 'databridge.db': { bytes: dbBytes, sha256: dbSha256 } } }
  await writeFile(join(input.directory, 'secret.key'), Buffer.from(input.secretKey).toString('base64') + '\n', { mode: 0o600 })
  await writeFile(join(input.directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  await writeFile(join(input.directory, 'RESTORE.txt'), [
    'DataBridge 在线备份恢复说明',
    '',
    `备份时间（快照）：${snapshotAt}；程序版本 ${app.version}；数据库结构版本 ${schemaVersion}；完整性检查（${input.check === 'full' ? 'integrity_check' : 'quick_check'}）：${check}`,
    '',
    '1. 停止 DataBridge 容器（docker compose stop databridge）。',
    '2. 先用 scripts/backup.sh 备份当前数据卷，以便需要时回退。',
    '3. 把本包中的 databridge.db 和 secret.key 复制到数据卷（容器内 /data）中，覆盖同名文件；删除数据卷中的 databridge.db-wal 和 databridge.db-shm。',
    '   若部署时通过环境变量 APP_SECRET_KEY 提供密钥，请确认其值与本包 secret.key 的内容一致。',
    '4. 用不低于备份时版本的镜像启动容器；结构版本较旧时，新版本启动会先自动备份再升级。',
    '5. 登录后检查接口、数据源连接和调用日志。',
    '',
    'secret.key 可以解密数据源密码等配置，请与 databridge.db 一样妥善保管，不要发送给无关人员。',
    '',
  ].join('\n'), { mode: 0o600 })
  progress('archive')
  const names = ['databridge.db', 'secret.key', 'manifest.json', 'RESTORE.txt']
  await archiveFiles(input.directory, names, join(input.directory, input.filename), 1)
  for (const name of names) await rm(join(input.directory, name), { force: true })
  parentPort!.postMessage({ type: 'ready', snapshotAt, schemaVersion, check, ok: check === 'ok', dbBytes, dbSha256,
    archiveBytes: (await stat(join(input.directory, input.filename))).size, archiveSha256: await sha256(join(input.directory, input.filename)) })
}

await main()
