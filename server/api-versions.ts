import { now, type Db } from './db.ts'
import { notFound } from './errors.ts'
import type { Cursor } from './input.ts'
import { parse, type JsonObject } from './json.ts'

/** Where a change came from: the admin pages, or an agent acting for its owner (/agent/v1). */
export type Channel = 'WEB' | 'AGENT'
/** Who changes something; username is null for changes the server makes itself. */
export interface ChangeActor { username: string | null; channel: Channel }
export const SERVER_ACTOR: ChangeActor = { username: null, channel: 'WEB' }

export type ApiVersionAction = 'BASELINE' | 'CREATE' | 'UPDATE' | 'ENABLE' | 'DISABLE' | 'RESTORE' | 'DELETE'
export interface ApiVersion {
  version: number; action: ApiVersionAction; channel: Channel; changedBy: string | null; changedAt: string
}

/** The configuration as stored, by the names the API routes use; a Xingchen application's settings stay encrypted. */
const CONFIG = `json_object('name', name, 'code', code, 'path', path, 'method', method, 'mode', mode,
  'enabled', json(iif(enabled = 1, 'true', 'false')), 'auth', auth, 'authConnectionId', auth_connection_id,
  'accessPolicy', json(access_policy), 'userAgents', json(user_agents), 'datasourceId', datasource_id, 'sql', sql_text,
  'searchPath', search_path, 'params', json(params), 'fields', json(fields), 'filters', json(filters), 'keyFields', json(key_fields),
  'cron', cron, 'cronTimezone', cron_timezone, 'allowEmpty', json(iif(allow_empty = 1, 'true', 'false')),
  'timeoutSeconds', timeout_seconds, 'maxRows', max_rows, 'coalesce', json(iif(coalesce_requests = 1, 'true', 'false')),
  'xingchenConnectionId', xingchen_connection_id, 'xingchen', xingchen)`

/**
 * Every configuration an API has had since 2.8.0, whoever changed it. Versions are never changed, and stay after the
 * API is deleted; only deleting the tenant removes them.
 */
export class ApiVersions {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  /** Keeps the API's current configuration; runs inside the transaction that changed it. */
  record(apiId: number, action: ApiVersionAction, actor: ChangeActor) {
    this.db.prepare(`INSERT INTO api_version (tenant_id, api_id, version, action, config, channel, changed_by, changed_at)
      SELECT tenant_id, id, version, ?, ${CONFIG}, ?, ?, ? FROM api WHERE id = ?`).run(action, actor.channel, actor.username, now(), apiId)
  }

  /** Newest first; nextBefore is the version to continue from. */
  list(tenantId: number, apiId: number, { before, limit }: Cursor = { before: undefined, limit: 50 }) {
    const items = this.db.prepare(`SELECT version, action, channel, changed_by AS changedBy, changed_at AS changedAt FROM api_version
      WHERE tenant_id = ? AND api_id = ? AND version < ? ORDER BY version DESC LIMIT ?`)
      .all(tenantId, apiId, before ?? Number.MAX_SAFE_INTEGER, limit + 1) as unknown as ApiVersion[]
    return { items: items.slice(0, limit), nextBefore: items.length > limit ? items[limit - 1].version : null }
  }

  get(tenantId: number, apiId: number, version: number): ApiVersion & { config: JsonObject } {
    const row = this.db.prepare(`SELECT version, action, channel, changed_by AS changedBy, changed_at AS changedAt, config FROM api_version
      WHERE tenant_id = ? AND api_id = ? AND version = ?`).get(tenantId, apiId, version) as unknown as (ApiVersion & { config: string }) | undefined
    if (!row) throw notFound('没有保存这个版本的历史')
    return { ...row, config: parse(row.config) as JsonObject }
  }
}
