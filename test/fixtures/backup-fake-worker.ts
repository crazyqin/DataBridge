import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

// Stands in for the backup worker, behaving as BACKUP_FAKE says: 'bad-check' writes an archive whose copy failed its
// check, 'crash' exits mid-way, 'hang' never finishes, 'archive-error' fails while archiving, 'good' succeeds.
const { directory, filename } = workerData as { directory: string; filename: string }
const mode = process.env.BACKUP_FAKE
parentPort!.postMessage({ type: 'progress', stage: 'copy' })
writeFileSync(join(directory, 'databridge.db'), 'partial copy')
if (mode === 'crash') process.exit(1)
if (mode === 'hang') setInterval(() => {}, 1000)
else if (mode === 'archive-error') throw new Error('tar: no space left on device')
else {
  writeFileSync(join(directory, filename), 'archive')
  const ok = mode === 'good'
  parentPort!.postMessage({ type: 'ready', snapshotAt: new Date().toISOString(), schemaVersion: 26, ok,
    check: ok ? 'ok' : '*** in database main ***\nPage 42: btreeInitPage() returns error code 11', dbBytes: 12, dbSha256: 'a'.repeat(64),
    archiveBytes: 7, archiveSha256: 'b'.repeat(64) })
}
