import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

// Works out, on a read-only connection of its own, how much space each table and index takes (dbstat) and how much
// the call details would take as JSON text against what they take as stored. Both read the whole database, so the
// monitor runs this on request and keeps the result.

const db = new DatabaseSync((workerData as { dbFile: string }).dbFile, { readOnly: true })
try {
  db.exec('BEGIN')
  const objects = db.prepare(`SELECT name, sum(pgsize) AS bytes, sum(pgsize - unused) AS used FROM dbstat GROUP BY name ORDER BY bytes DESC`)
    .all() as { name: string; bytes: number; used: number }[]
  const owner = new Map((db.prepare("SELECT name, tbl_name AS tableName, type FROM sqlite_schema WHERE type IN ('table', 'index')").all() as
    { name: string; tableName: string; type: string }[]).map(row => [row.name, row]))
  const details = ['request_detail_log', 'request_auth_log'].map(table => {
    // The stored size from the record header; the JSON size from the stored length of text, or the header of a compressed BLOB.
    const rows = db.prepare(`SELECT typeof(detail) AS type, octet_length(detail) AS stored,
      CASE WHEN typeof(detail) = 'blob' THEN substr(detail, 1, 5) END AS head FROM ${table}`).iterate() as
      Iterable<{ type: string; stored: number; head: Uint8Array | null }>
    const summary = { table, rows: 0, compressed: 0, storedBytes: 0, jsonBytes: 0 }
    for (const row of rows) {
      summary.rows++
      summary.storedBytes += row.stored
      if (row.type === 'blob' && row.head && row.head[0] === 1 && row.head.length === 5) {
        summary.compressed++
        summary.jsonBytes += Buffer.from(row.head).readUInt32LE(1)
      } else {
        summary.jsonBytes += row.stored
      }
    }
    return summary
  })
  db.exec('COMMIT')
  parentPort!.postMessage({ objects: objects.map(row => ({ ...row, table: owner.get(row.name)?.tableName ?? row.name,
    type: owner.get(row.name)?.type ?? 'internal' })), details })
} catch (error) {
  parentPort!.postMessage({ error: (error as Error).message })
} finally {
  db.close()
}
