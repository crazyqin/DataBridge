import { now, transaction, type Db } from './db.ts'
import { bad, conflict } from './errors.ts'
import { integer, list } from './input.ts'
import { isObject, type JsonObject } from './json.ts'
import type { SqlCaller, SqlLimits } from './slots.ts'
import { databaseKey } from './sources.ts'

export interface SqlSettingValues {
  databaseLimit: number; tenantLimit: number; userLimit: number; queueSeconds: number; queueMax: number; maxResultMb: number; maxRowMb: number
}

interface SettingRow {
  database_limit: number; tenant_limit: number; user_limit: number; queue_seconds: number; queue_max: number
  max_result_mb: number; max_row_mb: number; version: number; updated_at: string | null
}

/**
 * Platform-wide limits of SQL API calls. Every value is read when a call asks for a slot, so a change applies to the
 * next call. A database may have a limit of its own; a tenant's own limit is kept with the tenant.
 */
export class SqlSettings {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  private row(): SettingRow {
    return this.db.prepare('SELECT * FROM sql_setting WHERE id = 1').get() as unknown as SettingRow
  }

  limits(caller: SqlCaller): SqlLimits {
    const row = this.row()
    const database = this.db.prepare('SELECT max_concurrent AS n FROM sql_database_limit WHERE database_key = ?').get(caller.databaseKey) as { n: number } | undefined
    const tenant = this.db.prepare('SELECT max_concurrent_sql AS n FROM tenant WHERE id = ?').get(caller.tenantId) as { n: number | null } | undefined
    return { database: database?.n ?? row.database_limit, tenant: tenant?.n ?? row.tenant_limit, user: row.user_limit,
      queueSeconds: row.queue_seconds, queueMax: row.queue_max }
  }

  /** The size limits of one result, in bytes. */
  sizes(): { maxBytes: number; maxRowBytes: number } {
    const row = this.row()
    return { maxBytes: row.max_result_mb * 1024 * 1024, maxRowBytes: row.max_row_mb * 1024 * 1024 }
  }

  /** The settings with every database that a data source reaches or that has a limit of its own. */
  get(usage: Map<string, { running: number; waiting: number }> = new Map()) {
    const row = this.row()
    const overrides = new Map((this.db.prepare('SELECT database_key AS key, max_concurrent AS n FROM sql_database_limit').all() as { key: string; n: number }[])
      .map(({ key, n }) => [key, n]))
    const sources = this.db.prepare(`SELECT d.name, d.host, d.port, d.database, t.code AS tenantCode, t.name AS tenantName,
      (SELECT count(*) FROM api WHERE api.datasource_id = d.id AND api.mode = 'SQL') AS sqlApis
      FROM datasource d JOIN tenant t ON t.id = d.tenant_id WHERE t.status != 'DELETING' ORDER BY t.id, d.name`).all() as
      { name: string; host: string; port: number; database: string; tenantCode: string; tenantName: string; sqlApis: number }[]
    const databases = new Map<string, { key: string; limit: number | null; sources: { tenantCode: string; tenantName: string; name: string; sqlApis: number }[] }>()
    const entry = (key: string) => databases.get(key) ?? databases.set(key, { key, limit: overrides.get(key) ?? null, sources: [] }).get(key)!
    for (const source of sources) {
      entry(databaseKey(source)).sources.push({ tenantCode: source.tenantCode, tenantName: source.tenantName, name: source.name, sqlApis: source.sqlApis })
    }
    for (const key of overrides.keys()) entry(key)
    return {
      databaseLimit: row.database_limit, tenantLimit: row.tenant_limit, userLimit: row.user_limit,
      queueSeconds: row.queue_seconds, queueMax: row.queue_max, maxResultMb: row.max_result_mb, maxRowMb: row.max_row_mb,
      version: row.version, updatedAt: row.updated_at,
      databases: [...databases.values()].sort((a, b) => a.key.localeCompare(b.key))
        .map(database => ({ ...database, ...(usage.get(database.key) ?? { running: 0, waiting: 0 }) })),
    }
  }

  save(input: JsonObject) {
    const values: SqlSettingValues = {
      databaseLimit: integer(input, 'databaseLimit', '每个数据库的并发上限', 1, 1000),
      tenantLimit: integer(input, 'tenantLimit', '每个租户的并发上限', 1, 1000),
      userLimit: integer(input, 'userLimit', '每人的并发上限', 1, 1000),
      queueSeconds: integer(input, 'queueSeconds', '排队等待时间', 0, 120),
      queueMax: integer(input, 'queueMax', '排队人数上限', 0, 10_000),
      maxResultMb: integer(input, 'maxResultMb', '单次结果上限（MB）', 1, 100),
      maxRowMb: integer(input, 'maxRowMb', '单行上限（MB）', 1, 50),
    }
    if (values.maxRowMb > values.maxResultMb) throw bad('单行上限不能大于单次结果上限')
    const databases = list(input, 'databases', '数据库上限').map(item => {
      if (!isObject(item) || typeof item.key !== 'string' || !item.key || item.key.length > 600) throw bad('数据库上限中的数据库无效')
      return { key: item.key, limit: item.limit == null ? null : integer(item, 'limit', `${item.key} 的并发上限`, 1, 1000) }
    })
    if (new Set(databases.map(database => database.key)).size !== databases.length) throw bad('数据库上限中有重复的数据库')
    transaction(this.db, () => {
      if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== this.row().version) throw conflict('设置已被修改，请刷新后再保存')
      this.db.prepare(`UPDATE sql_setting SET database_limit = ?, tenant_limit = ?, user_limit = ?, queue_seconds = ?, queue_max = ?,
        max_result_mb = ?, max_row_mb = ?, version = version + 1, updated_at = ? WHERE id = 1`)
        .run(values.databaseLimit, values.tenantLimit, values.userLimit, values.queueSeconds, values.queueMax, values.maxResultMb, values.maxRowMb, now())
      this.db.prepare('DELETE FROM sql_database_limit').run()
      const insert = this.db.prepare('INSERT INTO sql_database_limit (database_key, max_concurrent) VALUES (?, ?)')
      for (const database of databases) if (database.limit !== null) insert.run(database.key, database.limit)
    })
  }
}
