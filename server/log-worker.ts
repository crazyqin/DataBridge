import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { encodeDetail } from './log-codec.ts'

// Reads and compresses call details stored as text, for LogMaintenance, on a read-only connection of its own: reading
// several MB of details per batch can take seconds when the disk is busy (a backup, say), which on the main thread
// would hold every request up. The main thread only writes the results.

/** A batch: the calls after `after`, at most `limit`. */
export interface DetailBatch { after: number; limit: number }
export interface CompressedDetail {
  table: 'request_detail_log' | 'request_auth_log'
  id: number
  /** The stored text's length in bytes, to check that it is still the text compressed. */
  bytes: number
  /** null when compressing would not pay (see encodeDetail). */
  packed: Uint8Array | null
  /** The API name the call was made under, from request details. */
  apiName: string | null
}
export interface CompressedBatch { last: number | null; items: CompressedDetail[] }

const db = new DatabaseSync((workerData as { dbFile: string }).dbFile, { readOnly: true })
const ids = db.prepare('SELECT id FROM request_log WHERE id > ? ORDER BY id LIMIT ?')
const texts = {
  request_detail_log: db.prepare(`SELECT log_id AS id, detail, octet_length(detail) AS bytes, json_extract(detail, '$.api.name') AS apiName
    FROM request_detail_log WHERE log_id > ? AND log_id <= ? AND typeof(detail) = 'text'`),
  request_auth_log: db.prepare(`SELECT log_id AS id, detail, octet_length(detail) AS bytes, NULL AS apiName
    FROM request_auth_log WHERE log_id > ? AND log_id <= ? AND typeof(detail) = 'text'`),
}

parentPort!.on('message', ({ after, limit }: DetailBatch) => {
  db.exec('BEGIN')
  try {
    const batch = ids.all(after, limit) as { id: number }[]
    if (!batch.length) return parentPort!.postMessage({ last: null, items: [] } satisfies CompressedBatch)
    const last = batch.at(-1)!.id
    const items: CompressedDetail[] = []
    for (const table of ['request_detail_log', 'request_auth_log'] as const) {
      for (const row of texts[table].all(after, last) as { id: number; detail: string; bytes: number; apiName: string | null }[]) {
        const stored = encodeDetail(row.detail)
        // Copied into a buffer of its own: a small Buffer shares its memory with others, which transferring would detach.
        items.push({ table, id: row.id, bytes: row.bytes, packed: typeof stored === 'string' ? null : new Uint8Array(stored), apiName: row.apiName })
      }
    }
    parentPort!.postMessage({ last, items } satisfies CompressedBatch,
      items.flatMap(item => item.packed ? [item.packed.buffer as ArrayBuffer] : []))
  } catch (error) {
    parentPort!.postMessage({ error: (error as Error).message })
  } finally {
    db.exec('COMMIT')
  }
})
