import pg from 'pg'
import { decrypt, encrypt, type Config } from './config.ts'
import { now, type Db } from './db.ts'
import { bad, conflict, forbidden, notFound } from './errors.ts'
import { choice, flag, integer, text } from './input.ts'
import type { JsonObject } from './json.ts'
import { poolCounters, runQuery } from './query.ts'

const SSL_MODES = ['disable', 'require', 'verify'] as const

export interface Datasource {
  id: number
  name: string
  host: string
  port: number
  database: string
  username: string
  ssl: (typeof SSL_MODES)[number]
  enabled: boolean
  version: number
  createdAt: string
  updatedAt: string
}

interface Row {
  id: number; tenant_id: number; name: string; host: string; port: number; database: string; username: string; password: string
  ssl: Datasource['ssl']; enabled: number; version: number; created_at: string; updated_at: string
}

/** host:port/database, the host in lower case; the same server reached by another name counts separately. */
export const databaseKey = (row: { host: string; port: number; database: string }) => `${row.host.toLowerCase()}:${row.port}/${row.database}`

const toSource = (row: Row): Datasource => ({
  id: row.id, name: row.name, host: row.host, port: row.port, database: row.database, username: row.username,
  ssl: row.ssl, enabled: row.enabled === 1, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})

export class Sources {
  private readonly pools = new Map<number, { version: number; pool: pg.Pool }>()
  private readonly db: Db
  private readonly config: Config

  constructor(db: Db, config: Config) {
    this.db = db
    this.config = config
  }

  /** A data source of the tenant; another tenant's is reported as missing. tenantId undefined skips the check. */
  private row(tenantId: number | undefined, id: number): Row {
    const row = this.db.prepare('SELECT * FROM datasource WHERE id = ?').get(id) as Row | undefined
    if (!row || (tenantId !== undefined && row.tenant_id !== tenantId)) throw notFound('数据源不存在')
    return row
  }

  list(tenantId: number): Datasource[] {
    return (this.db.prepare('SELECT * FROM datasource WHERE tenant_id = ? ORDER BY id DESC').all(tenantId) as unknown as Row[]).map(toSource)
  }

  get(tenantId: number, id: number): Datasource {
    return toSource(this.row(tenantId, id))
  }

  /** For references already known to be within the tenant, such as an API's data source. */
  load(id: number): Datasource {
    return toSource(this.row(undefined, id))
  }

  save(tenantId: number, id: number | undefined, input: JsonObject, actor: { platformAdmin: boolean } = { platformAdmin: false }): Datasource {
    const name = text(input, 'name', '名称', { max: 100 })
    const host = text(input, 'host', '主机', { max: 255, pattern: /^[A-Za-z0-9.\-:\[\]_]+$/ })
    const port = integer(input, 'port', '端口', 1, 65535, 5432)
    const database = text(input, 'database', '数据库名', { max: 63 })
    const username = text(input, 'username', '用户名', { max: 63 })
    const ssl = choice(input, 'ssl', 'SSL 模式', SSL_MODES, 'disable')
    const enabled = flag(input, 'enabled', '启用状态', true)
    const password = input.password
    if (password !== undefined && password !== null && typeof password !== 'string') throw bad('密码必须是字符串')
    const time = now()
    try {
      if (id === undefined) {
        if (!password) throw bad('请填写密码')
        const result = this.db.prepare(`INSERT INTO datasource (tenant_id, name, host, port, database, username, password, ssl, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(tenantId, name, host, port, database, username, encrypt(this.config.secretKey, password), ssl, enabled ? 1 : 0, time, time)
        return this.get(tenantId, Number(result.lastInsertRowid))
      }
      const version = integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER)
      const current = this.row(tenantId, id)
      if (current.version !== version) throw conflict('数据源已被修改，请刷新后再保存')
      // The people of a shared directory decide access in other tenants too; see Directory.guardShared.
      if (!actor.platformAdmin && this.directoryConfig(tenantId, true)?.datasourceId === id) throw forbidden('共享的人员目录使用的数据源只能由平台管理员修改')
      // Otherwise whoever may edit the data source could have the saved password sent to a server of their own.
      if (!password && (host.toLowerCase() !== current.host.toLowerCase() || port !== current.port)) throw bad('修改主机或端口后，请重新填写密码')
      const secret = password ? encrypt(this.config.secretKey, password) : current.password
      this.db.prepare(`UPDATE datasource SET name = ?, host = ?, port = ?, database = ?, username = ?, password = ?, ssl = ?,
        enabled = ?, version = version + 1, updated_at = ? WHERE id = ?`)
        .run(name, host, port, database, username, secret, ssl, enabled ? 1 : 0, time, id)
    } catch (error) {
      if (String((error as Error).message).includes('UNIQUE')) throw conflict('数据源名称已存在')
      throw error
    }
    this.close(id)
    return this.get(tenantId, id)
  }

  /** The tenant's own staff directory settings, if it has any (and, with sharedOnly, shares them). */
  private directoryConfig(tenantId: number, sharedOnly = false): { datasourceId: number } | undefined {
    const directory = this.db.prepare(`SELECT config FROM staff_directory WHERE tenant_id = ?${sharedOnly ? ' AND shared = 1' : ''}`).get(tenantId)
    return directory ? JSON.parse(decrypt(this.config.secretKey, String(directory.config))) : undefined
  }

  remove(tenantId: number, id: number) {
    this.row(tenantId, id)
    if (this.directoryConfig(tenantId)?.datasourceId === id) throw conflict('数据源正在被人员目录使用，无法删除')
    try {
      this.db.prepare('DELETE FROM datasource WHERE id = ?').run(id)
    } catch (error) {
      if (String((error as Error).message).includes('FOREIGN KEY')) throw conflict('数据源正在被 API 使用，无法删除')
      throw error
    }
    this.close(id)
  }

  /** The connection pool for the current version of an enabled data source. */
  pool(id: number): { source: Datasource; pool: pg.Pool } {
    const row = this.row(undefined, id)
    if (row.enabled !== 1) throw bad('数据源已停用')
    const cached = this.pools.get(id)
    if (cached?.version === row.version) return { source: toSource(row), pool: cached.pool }
    this.close(id)
    const pool = new pg.Pool({ ...this.settings(row), max: 5, idleTimeoutMillis: 60_000 })
    pool.on('error', () => {}) // idle connection dropped by the server; the pool replaces it
    this.pools.set(id, { version: row.version, pool })
    return { source: toSource(row), pool }
  }

  /** The connection pools open now, for the monitor. */
  poolStats() {
    return [...this.pools].map(([id, { pool }]) => {
      const row = this.db.prepare('SELECT d.name, t.code AS tenant FROM datasource d JOIN tenant t ON t.id = d.tenant_id WHERE d.id = ?').get(id) as
        { name: string; tenant: string } | undefined
      return { id, name: row?.name ?? null, tenant: row?.tenant ?? null, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount,
        max: pool.options.max ?? 10, ...poolCounters(pool) }
    })
  }

  /**
   * Settings for a connection of its own, outside the pool, and the database it reaches: SQL APIs of every tenant
   * that reach the same database share its concurrency limit.
   */
  client(id: number, applicationName: string): { source: Datasource; config: pg.ClientConfig; databaseKey: string } {
    const row = this.row(undefined, id)
    if (row.enabled !== 1) throw bad('数据源已停用')
    return { source: toSource(row), config: { ...this.settings(row), application_name: applicationName.slice(0, 63) }, databaseKey: databaseKey(row) }
  }

  private settings(row: Row): pg.ClientConfig {
    return {
      host: row.host,
      port: row.port,
      database: row.database,
      user: row.username,
      password: decrypt(this.config.secretKey, row.password),
      ssl: row.ssl === 'disable' ? false : { rejectUnauthorized: row.ssl === 'verify' },
      connectionTimeoutMillis: 5000,
      // TCP keepalive keeps NAT/firewall entries open and detects silently dropped connections.
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      application_name: 'databridge',
      options: `-c TimeZone=${this.config.timezone} -c DateStyle=ISO,YMD`,
    }
  }

  async test(tenantId: number, id: number) {
    const started = performance.now()
    this.row(tenantId, id)
    const { pool } = this.pool(id)
    const { rows } = await runQuery(pool, 'SELECT version() AS version', [], { timeoutSeconds: 10, maxRows: 1 })
    return { version: rows[0].version, elapsedMs: Math.round(performance.now() - started) }
  }

  /** Ends the pool of a data source that is being deleted or changed. */
  close(id: number) {
    const cached = this.pools.get(id)
    this.pools.delete(id)
    cached?.pool.end().catch(() => {})
  }

  async closeAll() {
    await Promise.all([...this.pools.values()].map(({ pool }) => pool.end().catch(() => {})))
    this.pools.clear()
  }
}
