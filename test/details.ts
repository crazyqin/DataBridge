import type { DatabaseSync } from 'node:sqlite'
import { decodeDetail } from '../server/log-codec.ts'

/** The stored details of a log table as JSON text, decompressed where stored compressed. */
export const storedDetails = (db: DatabaseSync, table: 'request_detail_log' | 'request_auth_log', logId?: number) =>
  (db.prepare(`SELECT detail FROM ${table}${logId === undefined ? '' : ' WHERE log_id = ?'}`).all(...(logId === undefined ? [] : [logId])) as
    { detail: string | Uint8Array }[]).map(row => decodeDetail(row.detail))
