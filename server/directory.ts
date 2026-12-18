import { Cron } from 'croner'
import { encrypt, decrypt, type Config } from './config.ts'
import { now, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError } from './errors.ts'
import { body, flag, integer, list, text, type Cursor, type Page } from './input.ts'
import type { JsonObject } from './json.ts'
import { runQuery, SourceError } from './query.ts'
import { parseSql, positional } from './sql.ts'
import type { Sources } from './sources.ts'
import type { QueryIdentity } from './external-auth.ts'
import { matchesRule, type AccessDecision, type AccessPolicy, type StaffMember } from './access.ts'

export interface DirectoryConfig {
  datasourceId: number; sql: string; cron: string; timezone: string; scheduled: boolean
  timeoutSeconds: number; maxRows: number; changeThreshold: number
  mapping: {
    staffNo: string; name: string; departments: string[]; employmentUnified: string; employmentLocal: string; posts: string[]
    /** More columns to keep for each person, for realtime SQL to use as :_staff_<name>; absent before 2.5.0. */
    extras?: ExtraField[]
  }
}
export interface ExtraField { name: string; column: string }

/**
 * Realtime SQL of an API with staff authorization can use the caller's directory record as :_staff_<name>
 * parameters, such as :_staff_post_1 or an extra field :_staff_post_area_id, so it needs no lookup of its own.
 */
export const STAFF_PARAM_PREFIX = '_staff_'
const EXTRA_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/
const RESERVED_NAME = /^(no|name|employment_unified|employment_local|department_\d+|post_\d+)$/i
const MAX_EXTRAS = 20

/** The fields a directory gives each person, by parameter name without the prefix, with the result column each comes from. */
export function staffFields(mapping: DirectoryConfig['mapping']): ExtraField[] {
  return [
    { name: 'no', column: mapping.staffNo }, { name: 'name', column: mapping.name },
    ...mapping.departments.map((column, i) => ({ name: `department_${i + 1}`, column })),
    { name: 'employment_unified', column: mapping.employmentUnified }, { name: 'employment_local', column: mapping.employmentLocal },
    ...mapping.posts.map((column, i) => ({ name: `post_${i + 1}`, column })),
    ...mapping.extras ?? [],
  ]
}

function extras(mapping: JsonObject): ExtraField[] {
  const values = list(mapping, 'extras', '扩展字段')
  if (values.length > MAX_EXTRAS) throw bad(`扩展字段最多 ${MAX_EXTRAS} 个`)
  const names = new Set<string>()
  return values.map(value => {
    const item = body(value)
    const name = text(item, 'name', '扩展字段参数名（字母开头，字母、数字和下划线，最长 40 个字符）', { max: 40, pattern: EXTRA_NAME })
    if (RESERVED_NAME.test(name)) throw bad(`参数名 ${name} 已用于固定字段，请换一个`)
    if (names.has(name.toLowerCase())) throw bad(`扩展字段参数名 ${name} 重复`)
    names.add(name.toLowerCase())
    return { name, column: text(item, 'column', `扩展字段 ${name} 的结果列`, { max: 100 }) }
  })
}

/**
 * Whether a person's record changed. Records synced before 2.5.0 have no fields; they are compared without them, so
 * the first sync after the upgrade does not report everyone as changed.
 */
function changed(previous: StaffMember, next: StaffMember): boolean {
  const { fields: _fields, ...rest } = next
  return JSON.stringify(previous) !== JSON.stringify(previous.fields === undefined ? rest : next)
}
interface State { config: string; version: number; snapshot_version: number; synced_at: string | null; shared: number }
/** Who changes a directory: a shared one is the platform administrators' to change. */
export interface DirectoryActor { platformAdmin: boolean }
interface SyncRow {
  id: number; status: string; candidate: string | null; config_version: number; source_version: number; baseline_version: number
}

export function normalizeStaff(rows: JsonObject[], mapping: DirectoryConfig['mapping']): StaffMember[] {
  const ids = new Set<string>()
  return rows.map((row, index) => {
    const read = (column: string, required = false): string | null => {
      if (!Object.hasOwn(row, column)) throw bad(`同步结果缺少映射列 ${column}`)
      const value = row[column]
      if (value !== null && typeof value !== 'string') throw bad(`第 ${index + 1} 行 ${column} 必须是文本，请在 SQL 中转换类型`)
      const result = typeof value === 'string' ? value.trim() : ''
      if (result.length > 300 || /[\x00-\x1f]/.test(result)) throw bad(`第 ${index + 1} 行 ${column} 文本无效`)
      if (required && !result) throw bad(`第 ${index + 1} 行 ${column} 不能为空`)
      return result || null
    }
    const staffNo = read(mapping.staffNo, true)!
    if (ids.has(staffNo)) throw bad('同步结果工号重复，已保留原目录')
    ids.add(staffNo)
    return { staffNo, name: read(mapping.name, true)!, department: mapping.departments.map(column => read(column)),
      employmentUnified: read(mapping.employmentUnified), employmentLocal: read(mapping.employmentLocal),
      posts: [...new Set(mapping.posts.map(column => read(column)).filter((value): value is string => value !== null))],
      fields: Object.fromEntries(staffFields(mapping).map(field => [field.name, read(field.column)])) }
  })
}

/** One staff directory per tenant, each with its own schedule, sync lock and candidate batches. */
export class Directory {
  private readonly jobs = new Map<number, Cron>()
  private readonly running = new Set<number>()
  private db: Db
  private sources: Sources
  private config: Config
  constructor(db: Db, sources: Sources, config: Config) { this.db = db; this.sources = sources; this.config = config }

  private state(tenantId: number) { return this.db.prepare('SELECT * FROM staff_directory WHERE tenant_id = ?').get(tenantId) as State | undefined }
  private settings(tenantId: number): DirectoryConfig | null {
    const state = this.state(tenantId)
    return state ? JSON.parse(decrypt(this.config.secretKey, state.config)) as DirectoryConfig : null
  }
  /** The tenant whose staff decide access for this tenant: the shared directory if it chose that, else its own. */
  private source(tenantId: number): number {
    return (this.db.prepare('SELECT directory_tenant_id AS id FROM tenant WHERE id = ?').get(tenantId) as { id: number | null } | undefined)?.id ?? tenantId
  }
  private count(tenantId: number) { return Number(this.db.prepare('SELECT count(*) AS n FROM staff_member WHERE tenant_id = ?').get(tenantId)!.n) }
  /** The directory version access decisions of this tenant use. */
  effectiveVersion(tenantId: number): number { return this.state(this.source(tenantId))?.snapshot_version ?? 0 }

  /**
   * The tenant's own directory, with how it is shared: sharedDirectory is the platform's shared one, if any (never its
   * settings); usingShared whether access is decided by it; usedByOtherTenants how many tenants use this one.
   */
  get(tenantId: number) {
    const state = this.state(tenantId)
    const shared = this.db.prepare(`SELECT d.tenant_id AS tenantId, t.name, d.snapshot_version AS snapshotVersion, d.synced_at AS syncedAt
      FROM staff_directory d JOIN tenant t ON t.id = d.tenant_id WHERE d.shared = 1`).get() as
      { tenantId: number; name: string; snapshotVersion: number; syncedAt: string | null } | undefined
    return { config: this.settings(tenantId),
      version: state?.version ?? 0, snapshotVersion: state?.snapshot_version ?? 0, syncedAt: state?.synced_at ?? null,
      count: this.count(tenantId), running: this.running.has(tenantId),
      nextSyncAt: this.jobs.get(tenantId)?.nextRun()?.toISOString() ?? null,
      shared: state?.shared === 1,
      usedByOtherTenants: Number(this.db.prepare('SELECT count(*) AS n FROM tenant WHERE directory_tenant_id = ?').get(tenantId)!.n),
      usingShared: this.source(tenantId) !== tenantId,
      sharedDirectory: shared && shared.tenantId !== tenantId ? { ...shared, count: this.count(shared.tenantId) } : null }
  }

  /** Tenants whose access is decided by this tenant's directory. */
  private users(tenantId: number): number[] {
    return (this.db.prepare('SELECT id FROM tenant WHERE coalesce(directory_tenant_id, id) = ?').all(tenantId) as { id: number }[]).map(row => row.id)
  }

  /**
   * The :_staff_ parameters realtime SQL of this tenant can use: the fields of the directory that decides its access,
   * as configured (a field added is filled in by the next sync). Columns are shown for the tenant's own directory only.
   */
  parameters(tenantId: number): { name: string; column: string | null }[] {
    const directory = this.source(tenantId), config = this.settings(directory)
    if (!config) return []
    return staffFields(config.mapping).map(field => ({ name: STAFF_PARAM_PREFIX + field.name, column: directory === tenantId ? field.column : null }))
  }

  /** Refuses a change that would take away a field realtime SQL of these tenants uses; fields are what stays. */
  private keepUsedFields(tenants: number[], fields: () => ExtraField[]) {
    if (!tenants.length) return
    const apis = this.db.prepare(`SELECT name, sql_text AS sql FROM api WHERE mode = 'REALTIME' AND auth = 'EXTERNAL'
      AND instr(sql_text, ':${STAFF_PARAM_PREFIX}') > 0 AND tenant_id IN (${tenants.map(() => '?').join(',')}) ORDER BY id`).all(...tenants) as
      { name: string; sql: string }[]
    if (!apis.length) return
    const available = new Set(fields().map(field => STAFF_PARAM_PREFIX + field.name))
    for (const api of apis) {
      const missing = parseSql(api.sql).names.find(name => name.startsWith(STAFF_PARAM_PREFIX) && !available.has(name))
      if (missing) throw conflict(`接口「${api.name}」的 SQL 使用了人员目录参数 :${missing}，改动后目录不再提供它。请先修改接口`)
    }
  }

  /**
   * The caller's directory record as :_staff_ parameter values (without the prefix), for realtime SQL; the record is
   * the one authorize found. Empty fields are null. Records synced before 2.5.0 have none.
   */
  staffValues(tenantId: number, policy: AccessPolicy, identity: QueryIdentity | undefined): Record<string, string | null> {
    const value = identity?.[policy.staffBinding]
    const staffNo = typeof value === 'string' ? value.trim() : ''
    const row = staffNo ? this.db.prepare('SELECT data FROM staff_member WHERE tenant_id = ? AND staff_no = ?').get(this.source(tenantId), staffNo) : undefined
    if (!row) throw forbidden('工号不在当前有效人员目录')
    return (JSON.parse(String(row.data)) as StaffMember).fields ?? {}
  }

  /** Platform administrators share one directory at a time; it stays shared while other tenants use it. */
  setShared(tenantId: number, input: JsonObject) {
    const shared = flag(input, 'shared', '共享人员目录', false)
    transaction(this.db, () => {
      const state = this.state(tenantId)
      if (shared) {
        if (!state) throw bad('请先配置并同步人员目录，再共享')
        const other = this.db.prepare('SELECT t.name FROM staff_directory d JOIN tenant t ON t.id = d.tenant_id WHERE d.shared = 1 AND d.tenant_id != ?').get(tenantId) as { name: string } | undefined
        if (other) throw conflict(`已共享「${other.name}」的人员目录，请先取消其共享`)
        if (this.source(tenantId) !== tenantId) throw conflict('当前租户正在使用共享目录，不能再共享自己的目录')
      } else if (state?.shared && this.get(tenantId).usedByOtherTenants) {
        throw conflict('其他租户正在使用这个人员目录，请先让它们改用自己的目录，再取消共享')
      }
      if (state) this.db.prepare('UPDATE staff_directory SET shared = ? WHERE tenant_id = ?').run(shared ? 1 : 0, tenantId)
    })
    return this.get(tenantId)
  }

  /** A tenant decides access by the shared directory or by its own; its own settings and staff are kept either way. */
  useShared(tenantId: number, input: JsonObject) {
    const use = flag(input, 'useShared', '使用共享目录', false)
    transaction(this.db, () => {
      const shared = this.db.prepare('SELECT tenant_id AS id FROM staff_directory WHERE shared = 1').get() as { id: number } | undefined
      if (use && (!shared || shared.id === tenantId)) throw bad('当前没有其他租户共享的人员目录')
      this.keepUsedFields([tenantId], () => {
        const next = this.settings(use ? shared!.id : tenantId)
        return next ? staffFields(next.mapping) : []
      })
      this.db.prepare('UPDATE tenant SET directory_tenant_id = ? WHERE id = ?').run(use ? shared!.id : null, tenantId)
    })
    return this.get(tenantId)
  }

  validate(tenantId: number, input: JsonObject): DirectoryConfig {
    const mapping = body(input.mapping ?? null)
    const columns = (key: string, maximum: number) => {
      const values = list(mapping, key, key)
      if (!values.length || values.length > maximum) throw bad(`请配置 1 到 ${maximum} 个${key}映射`)
      return values.map(value => text({ value }, 'value', '结果列名', { max: 100 }))
    }
    const result: DirectoryConfig = {
      datasourceId: integer(input, 'datasourceId', '数据源', 1, Number.MAX_SAFE_INTEGER),
      sql: text(input, 'sql', '人员同步 SQL', { max: 100_000 }),
      cron: text({ cron: input.cron ?? '0 0 2 * * *' }, 'cron', '同步 Cron', { max: 100 }),
      timezone: text({ timezone: input.timezone ?? this.config.timezone }, 'timezone', '时区', { max: 100 }),
      scheduled: flag(input, 'scheduled', '定时同步', true),
      timeoutSeconds: integer(input, 'timeoutSeconds', '超时秒数', 1, 120, 60),
      maxRows: integer(input, 'maxRows', '最大人数', 1, 1_000_000, 100_000),
      changeThreshold: integer(input, 'changeThreshold', '变化阈值百分比', 1, 100, 20),
      mapping: {
        staffNo: text(mapping, 'staffNo', '工号列', { max: 100 }), name: text(mapping, 'name', '姓名列', { max: 100 }),
        employmentUnified: text(mapping, 'employmentUnified', '统一用工方式列', { max: 100 }),
        employmentLocal: text(mapping, 'employmentLocal', '本地用工方式列', { max: 100 }),
        departments: columns('departments', 4), posts: columns('posts', 2), extras: extras(mapping),
      },
    }
    const mapped = staffFields(result.mapping).map(field => field.column)
    if (new Set(mapped).size !== mapped.length) throw bad('字段映射不能重复')
    if (parseSql(result.sql).names.length) throw bad('人员同步 SQL 不能包含请求或身份参数')
    this.sources.get(tenantId, result.datasourceId)
    try {
      new Intl.DateTimeFormat('en', { timeZone: result.timezone })
      if (!new Cron(result.cron, { paused: true, timezone: result.timezone }).nextRun()) throw new Error()
    } catch { throw bad('同步 Cron 或时区无效') }
    return result
  }

  /**
   * A shared directory decides access for other tenants too, so while it is shared only platform administrators
   * change what it holds: its settings, a forced overwrite and the data source it reads (Sources.save).
   */
  private guardShared(tenantId: number, actor: DirectoryActor, action: string) {
    if (this.state(tenantId)?.shared === 1 && !actor.platformAdmin) throw forbidden(`共享的人员目录只能由平台管理员${action}`)
  }

  save(tenantId: number, input: JsonObject, actor: DirectoryActor = { platformAdmin: false }) {
    this.guardShared(tenantId, actor, '修改')
    const settings = this.validate(tenantId, input)
    const expected = integer(input, 'version', '目录配置版本', 0, Number.MAX_SAFE_INTEGER)
    transaction(this.db, () => {
      if ((this.state(tenantId)?.version ?? 0) !== expected) throw conflict('目录配置已修改，请刷新')
      this.keepUsedFields(this.users(tenantId), () => staffFields(settings.mapping))
      this.db.prepare(`INSERT INTO staff_directory (tenant_id, config) VALUES (?, ?)
        ON CONFLICT(tenant_id) DO UPDATE SET config = excluded.config, version = version + 1`).run(tenantId, encrypt(this.config.secretKey, JSON.stringify(settings)))
      this.db.prepare("UPDATE directory_sync SET status = 'SUPERSEDED', candidate = NULL WHERE tenant_id = ? AND status = 'PENDING'").run(tenantId)
    })
    this.schedule(tenantId)
    return this.get(tenantId)
  }

  start() {
    this.db.prepare("UPDATE directory_sync SET status = 'FAILED', finished_at = ?, error = '服务重启，同步中断', candidate = NULL WHERE status = 'RUNNING'").run(now())
    for (const { tenant_id } of this.db.prepare('SELECT tenant_id FROM staff_directory').all() as { tenant_id: number }[]) this.schedule(tenant_id)
  }
  stop() {
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
  }
  /** Brings the tenant's schedule in line with its configuration; a tenant that is not active has none. */
  schedule(tenantId: number) {
    this.jobs.get(tenantId)?.stop()
    this.jobs.delete(tenantId)
    const active = this.db.prepare("SELECT 1 FROM tenant WHERE id = ? AND status = 'ACTIVE'").get(tenantId)
    const state = this.get(tenantId)
    if (active && state.config?.scheduled) this.jobs.set(tenantId, new Cron(state.config.cron, { timezone: state.config.timezone, protect: true },
      async () => { await this.sync(tenantId, 'SCHEDULED').catch(() => {}) }))
  }

  async preview(tenantId: number, input: JsonObject) {
    const settings = this.validate(tenantId, input)
    const { pool } = this.sources.pool(settings.datasourceId)
    const result = await runQuery(pool, positional(parseSql(settings.sql), () => 'text'), [], { ...settings, maxRows: 20 })
    this.checkColumns(result.columns, settings.mapping)
    return { rows: normalizeStaff(result.rows, settings.mapping), truncated: result.truncated }
  }

  private checkColumns(columns: string[], mapping: DirectoryConfig['mapping']) {
    const missing = staffFields(mapping).map(field => field.column).find(column => !columns.includes(column))
    if (missing) throw bad(`同步结果缺少映射列 ${missing}`)
  }

  async sync(tenantId: number, trigger = 'MANUAL') {
    if (this.running.has(tenantId)) throw conflict('人员目录正在同步')
    const state = this.get(tenantId), settings = state.config
    if (!settings) throw bad('请先配置人员目录')
    this.running.add(tenantId)
    let logId: number | undefined
    try {
      const source = this.sources.load(settings.datasourceId)
      logId = Number(this.db.prepare(`INSERT INTO directory_sync (tenant_id, started_at, trigger, status, config_version, source_version, baseline_version)
        VALUES (?, ?, ?, 'RUNNING', ?, ?, ?)`).run(tenantId, now(), trigger, state.version, source.version, state.snapshotVersion).lastInsertRowid)
      this.db.prepare("UPDATE directory_sync SET status = 'SUPERSEDED', candidate = NULL WHERE tenant_id = ? AND status = 'PENDING'").run(tenantId)
      const result = await runQuery(this.sources.pool(settings.datasourceId).pool, positional(parseSql(settings.sql), () => 'text'), [], settings)
      this.checkColumns(result.columns, settings.mapping)
      if (result.truncated) throw bad('人员数量超过最大行数，已保留原目录')
      const people = normalizeStaff(result.rows, settings.mapping)
      if (!people.length && !state.snapshotVersion) throw bad('首次同步结果为空，尚未建立目录')
      const old = new Map(this.all(tenantId).map(person => [person.staffNo, person]))
      const ids = new Set(people.map(person => person.staffNo))
      const added = people.filter(person => !old.has(person.staffNo)).length
      const removed = [...old.keys()].filter(id => !ids.has(id)).length
      const updated = people.filter(person => old.has(person.staffNo) && changed(old.get(person.staffNo)!, person)).length
      const ratio = old.size ? Math.max(Math.abs(people.length - old.size), added, removed) / old.size * 100 : people.length ? 100 : 0
      const blocked = state.snapshotVersion > 0 && (!people.length || ratio > settings.changeThreshold)
      transaction(this.db, () => {
        this.checkVersion(tenantId, state.version, source.version, state.snapshotVersion)
        this.db.prepare('UPDATE directory_sync SET status = ?, finished_at = ?, summary = ?, candidate = ? WHERE id = ?')
          .run('PENDING', now(), JSON.stringify({ before: old.size, after: people.length, added, removed, updated, changePercent: ratio }), JSON.stringify(people), logId!)
        if (!blocked) this.publish(tenantId, logId!, false)
      })
      return { id: logId, status: blocked ? 'PENDING' : 'SUCCESS' }
    } catch (error) {
      if (logId) this.db.prepare("UPDATE directory_sync SET status = 'FAILED', finished_at = ?, error = ?, candidate = NULL WHERE id = ?")
        .run(now(), error instanceof SourceError ? `${error.message}：${error.detail}` : (error as Error).message, logId)
      throw error
    } finally { this.running.delete(tenantId) }
  }

  private checkVersion(tenantId: number, configVersion: number, sourceVersion: number, baselineVersion: number) {
    const current = this.get(tenantId)
    if (!current.config || current.version !== configVersion || current.snapshotVersion !== baselineVersion
      || this.sources.load(current.config.datasourceId).version !== sourceVersion) throw conflict('目录或数据源已变更，请重新同步')
  }
  private publish(tenantId: number, id: number, forced: boolean) {
    const row = this.db.prepare('SELECT * FROM directory_sync WHERE id = ? AND tenant_id = ?').get(id, tenantId) as SyncRow | undefined
    if (!row || row.status !== 'PENDING' || !row.candidate) throw conflict('该批次不是可覆盖的候选数据，请重新同步')
    this.checkVersion(tenantId, row.config_version, row.source_version, row.baseline_version)
    const people = JSON.parse(row.candidate) as StaffMember[]
    this.db.prepare('DELETE FROM staff_member WHERE tenant_id = ?').run(tenantId)
    const insert = this.db.prepare('INSERT INTO staff_member (tenant_id, staff_no, data) VALUES (?, ?, ?)')
    for (const person of people) insert.run(tenantId, person.staffNo, JSON.stringify(person))
    this.db.prepare('UPDATE staff_directory SET snapshot_version = snapshot_version + 1, synced_at = ? WHERE tenant_id = ?').run(now(), tenantId)
    this.db.prepare('UPDATE directory_sync SET status = ?, candidate = NULL, finished_at = ? WHERE id = ?').run(forced ? 'FORCED' : 'SUCCESS', now(), id)
  }
  force(tenantId: number, id: number, actor: DirectoryActor = { platformAdmin: false }) {
    if (this.running.has(tenantId)) throw conflict('目录正在同步，请稍后覆盖')
    this.guardShared(tenantId, actor, '强制覆盖')
    transaction(this.db, () => this.publish(tenantId, id, true))
    return this.get(tenantId)
  }
  history(tenantId: number, { before, limit }: Cursor = { before: undefined, limit: 50 }) {
    const rows = this.db.prepare(`SELECT id, started_at AS startedAt, finished_at AS finishedAt, trigger, status, summary, error FROM directory_sync
      WHERE tenant_id = ? AND id < ? ORDER BY id DESC LIMIT ?`).all(tenantId, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    return { items: rows.slice(0, limit).map(row => ({ ...row, summary: row.summary ? JSON.parse(String(row.summary)) : null })),
      nextBefore: rows.length > limit ? Number(rows[limit - 1].id) : null }
  }
  candidate(tenantId: number, id: number, { page, pageSize }: Page = { page: 1, pageSize: 50 }) {
    const row = this.db.prepare('SELECT candidate FROM directory_sync WHERE id = ? AND tenant_id = ? AND status = ?').get(id, tenantId, 'PENDING')
    if (!row?.candidate) throw bad('该批次没有待覆盖数据')
    const people = JSON.parse(String(row.candidate)) as StaffMember[]
    const previous = new Map(this.all(tenantId).map(person => [person.staffNo, person]))
    const ids = new Set(people.map(person => person.staffNo))
    const changes = people.flatMap<{ kind: string; person: StaffMember; previous: StaffMember | null }>(person => !previous.has(person.staffNo) ? [{ kind: '新增', person, previous: null }]
      : changed(previous.get(person.staffNo)!, person) ? [{ kind: '变更', person, previous: previous.get(person.staffNo)! }] : [])
    changes.push(...[...previous.values()].filter(person => !ids.has(person.staffNo)).map(person => ({ kind: '移除', person, previous: person })))
    return { items: changes.slice((page - 1) * pageSize, page * pageSize), total: changes.length, page, pageSize }
  }
  /** Staff of a directory itself; members and options below follow the directory the tenant decides access by. */
  private all(tenantId: number): StaffMember[] {
    return this.db.prepare('SELECT data FROM staff_member WHERE tenant_id = ? ORDER BY staff_no').all(tenantId).map(row => JSON.parse(String(row.data)))
  }
  members(tenantId: number, search = '', { page, pageSize }: Page = { page: 1, pageSize: 50 }) {
    const directory = this.source(tenantId)
    const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`
    const where = "tenant_id = ? AND (staff_no LIKE ? ESCAPE '\\' OR json_extract(data, '$.name') LIKE ? ESCAPE '\\')"
    return { items: this.db.prepare(`SELECT data FROM staff_member WHERE ${where} ORDER BY staff_no LIMIT ? OFFSET ?`)
        .all(directory, pattern, pattern, pageSize, (page - 1) * pageSize).map(row => JSON.parse(String(row.data)) as StaffMember),
      total: Number(this.db.prepare(`SELECT count(*) AS n FROM staff_member WHERE ${where}`).get(directory, pattern, pattern)!.n), page, pageSize }
  }
  options(tenantId: number) {
    const departments = new Map<string, (string | null)[]>(), unified = new Set<string>(), local = new Set<string>(), posts = new Set<string>()
    for (const person of this.all(this.source(tenantId))) {
      person.department.forEach((part, i) => { if (part) { const path = person.department.slice(0, i + 1); departments.set(JSON.stringify(path), path) } })
      if (person.employmentUnified) unified.add(person.employmentUnified)
      if (person.employmentLocal) local.add(person.employmentLocal)
      person.posts.forEach(post => posts.add(post))
    }
    return { departments: [...departments.values()], employmentUnified: [...unified].sort(), employmentLocal: [...local].sort(), posts: [...posts].sort() }
  }

  decide(tenantId: number, policy: AccessPolicy, staffNo: string | null, policyVersion: number | null = null): AccessDecision {
    const directory = this.source(tenantId)
    const decision = (allowed: boolean, reason: string, rule: string | null = null): AccessDecision =>
      ({ allowed, reason, rule, staffNo, directoryVersion: this.state(directory)?.snapshot_version ?? 0, policyVersion })
    if (!policy.enabled) return decision(true, '未开启人员授权')
    if (!this.state(directory)?.snapshot_version) return decision(false, '人员目录尚未建立')
    const row = staffNo ? this.db.prepare('SELECT data FROM staff_member WHERE tenant_id = ? AND staff_no = ?').get(directory, staffNo) : undefined
    if (!row) return decision(false, '工号不在当前有效人员目录')
    const person = JSON.parse(String(row.data)) as StaffMember
    const deny = policy.deny.findIndex(rule => matchesRule(person, rule))
    if (deny >= 0) return decision(false, '命中拒绝规则', `deny:${deny + 1}`)
    const allow = policy.allow.findIndex(rule => matchesRule(person, rule))
    return allow >= 0 ? decision(true, '命中允许规则', `allow:${allow + 1}`) : decision(false, '未命中允许规则')
  }
  authorize(tenantId: number, policy: AccessPolicy, identity: QueryIdentity | undefined, version: number | null, diagnostic?: (decision: AccessDecision) => void) {
    const value = identity?.[policy.staffBinding]
    if (policy.enabled && (typeof value !== 'string' || !value.trim())) throw new HttpError(502, '身份服务未提供有效工号')
    const decision = this.decide(tenantId, policy, typeof value === 'string' ? value.trim() : null, version)
    diagnostic?.(decision)
    if (!decision.allowed) throw forbidden('没有当前接口的调用权限')
    return decision
  }
}
