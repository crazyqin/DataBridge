import { STAFF_PARAM_PREFIX } from './access.ts'
import { createHash } from 'node:crypto'
import { decrypt, encrypt, type Config } from './config.ts'
import { now, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, notFound } from './errors.ts'
import { validateExternalAuth, type ExternalAuthConfig } from './external-auth.ts'
import { choice, flag, integer, text } from './input.ts'
import { parse, stringify, type JsonObject } from './json.ts'
import { parseSql } from './sql.ts'
import { validatePlatform } from './xingchen.ts'
import { validateDataSkill, type DataSkillConfig } from './dataskill-config.ts'
import { DEFAULT_TENANT } from './tenants.ts'

export type ConnectionKind = 'EXTERNAL_AUTH' | 'XINGCHEN' | 'DATASKILL'
export type ConnectionConfig = ExternalAuthConfig | { baseUrl: string } | DataSkillConfig
export interface Connection {
  id: number; tenantId: number; kind: ConnectionKind; name: string; config: ConnectionConfig; version: number
  createdAt: string; updatedAt: string
  /** Whether every tenant may use it; identity services and Xingchen platforms can be shared, only by platform administrators. */
  shared: boolean
  /** Whether it belongs to the tenant looking at it rather than being shared by another. */
  owned: boolean
  /** The viewing tenant's APIs that use it. */
  usedBy: { id: number; name: string }[]
  /** Other tenants' APIs and Studio entries using it, counted for its own tenant only. */
  usedByOtherTenants: number
  usedByConnections: { id: number; name: string }[]
  activeIntegration: boolean
}
interface StoredConnection {
  id: number; tenant_id: number; kind: ConnectionKind; name: string; config: string; version: number; shared: number; created_at: string; updated_at: string
}
/** Who changes a connection: a shared one is the platform administrators' to change. */
export interface ConnectionActor { platformAdmin: boolean }

/** Shared connection settings are encrypted as a whole, including internal addresses. */
export class Connections {
  private readonly db: Db
  private readonly config: Config
  constructor(db: Db, config: Config) { this.db = db; this.config = config }

  private studioConnections() {
    const rows = this.db.prepare("SELECT id, name, config, version FROM connection WHERE kind = 'DATASKILL' ORDER BY id").all() as
      { id: number; name: string; config: string; version: number }[]
    return rows.map(row => ({ id: row.id, name: row.name, version: row.version,
      config: parse(decrypt(this.config.secretKey, row.config)) as unknown as DataSkillConfig }))
  }

  /** Studio entries live in the default tenant; for a shared identity service of another tenant they are foreign users. */
  private studioUsers(row: StoredConnection) {
    return row.kind === 'EXTERNAL_AUTH' ? this.studioConnections().filter(c => c.config.authConnectionId === row.id).map(({ id, name }) => ({ id, name })) : []
  }

  /** As seen from the viewing tenant: other tenants' API names never appear. */
  private decode(row: StoredConnection, viewer: number): Connection {
    const config = parse(decrypt(this.config.secretKey, row.config)) as unknown as ConnectionConfig
    const owned = row.tenant_id === viewer
    const studios = this.studioUsers(row)
    const studiosHere = viewer === DEFAULT_TENANT ? studios : []
    const foreignApis = Number(this.db.prepare('SELECT count(*) AS n FROM api WHERE (auth_connection_id = ? OR xingchen_connection_id = ?) AND tenant_id != ?')
      .get(row.id, row.id, row.tenant_id)!.n)
    return { id: row.id, tenantId: row.tenant_id, kind: row.kind, name: row.name, version: row.version, config, shared: row.shared === 1, owned,
      activeIntegration: row.kind === 'DATASKILL' && (config as DataSkillConfig).enabled,
      usedByConnections: studiosHere,
      usedByOtherTenants: owned ? foreignApis + (row.tenant_id === DEFAULT_TENANT ? 0 : studios.length) : 0,
      createdAt: row.created_at, updatedAt: row.updated_at,
      usedBy: this.db.prepare('SELECT id, name FROM api WHERE (auth_connection_id = ? OR xingchen_connection_id = ?) AND tenant_id = ? ORDER BY id')
        .all(row.id, row.id, viewer) as { id: number; name: string }[] }
  }
  /** The tenant's connections and those other tenants share. */
  list(tenantId: number) {
    return (this.db.prepare('SELECT * FROM connection WHERE tenant_id = ? OR shared = 1 ORDER BY kind, id')
      .all(tenantId) as unknown as StoredConnection[])
      .map(row => {
        const { config, ...summary } = this.decode(row, tenantId)
        // Selectors need identity field names and caller-header metadata, never signing secrets or addresses.
        const auth = row.kind === 'EXTERNAL_AUTH' ? config as ExternalAuthConfig : null
        return { ...summary, bindings: auth?.bindings ?? [], inputHeader: auth?.inputHeader ?? '', inputPrefix: auth?.inputPrefix ?? '' }
      })
  }
  /** A connection of the tenant, with its settings; another tenant's, shared or not, is reported as missing. */
  get(tenantId: number, id: number, kind?: ConnectionKind): Connection {
    const row = this.db.prepare('SELECT * FROM connection WHERE id = ? AND tenant_id = ?').get(id, tenantId) as StoredConnection | undefined
    if (!row) throw notFound('连接不存在，请重新选择')
    if (kind && row.kind !== kind) throw bad('所选连接类型不匹配')
    return this.decode(row, tenantId)
  }
  /** For references already checked, such as an API's connections. */
  load(id: number, kind?: ConnectionKind): Connection {
    const row = this.db.prepare('SELECT tenant_id FROM connection WHERE id = ?').get(id) as { tenant_id: number } | undefined
    if (!row) throw notFound('连接不存在，请重新选择')
    return this.get(row.tenant_id, id, kind)
  }
  /** The tenant a connection belongs to. */
  owner(id: number): number | undefined {
    return (this.db.prepare('SELECT tenant_id FROM connection WHERE id = ?').get(id) as { tenant_id: number } | undefined)?.tenant_id
  }
  /** A connection the tenant may use: its own, or one shared with every tenant. The settings stay on the server. */
  private usable(tenantId: number, id: number, kind: ConnectionKind): ConnectionConfig {
    const row = this.db.prepare('SELECT * FROM connection WHERE id = ? AND (tenant_id = ? OR shared = 1)').get(id, tenantId) as StoredConnection | undefined
    if (!row) throw notFound('连接不存在，请重新选择')
    if (row.kind !== kind) throw bad('所选连接类型不匹配')
    return this.decode(row, tenantId).config
  }
  auth(tenantId: number, id: number): ExternalAuthConfig { return this.usable(tenantId, id, 'EXTERNAL_AUTH') as ExternalAuthConfig }
  platform(tenantId: number, id: number): { baseUrl: string } { return this.usable(tenantId, id, 'XINGCHEN') as { baseUrl: string } }

  /** Every tenant's shared identity services with their text fields, for platform settings; never addresses or secrets. */
  sharedIdentities() {
    return (this.db.prepare(`SELECT c.id, c.name, c.config, t.name AS tenantName FROM connection c JOIN tenant t ON t.id = c.tenant_id
      WHERE c.shared = 1 AND c.kind = 'EXTERNAL_AUTH' ORDER BY c.id`).all() as { id: number; name: string; config: string; tenantName: string }[])
      .map(({ config, ...row }) => ({ ...row, staffBindings: (parse(decrypt(this.config.secretKey, config)) as unknown as ExternalAuthConfig)
        .bindings.filter(binding => binding.type === 'string').map(binding => binding.name) }))
  }

  /** The staff number field agent management takes from this connection, if it uses it (see AgentSettings). */
  private agentBinding(id: number): string | undefined {
    return (this.db.prepare('SELECT staff_binding AS name FROM agent_setting WHERE auth_connection_id = ?').get(id) as { name: string } | undefined)?.name
  }

  /** Whether other tenants or agent management use connections this tenant shares; the tenant cannot be deleted then. */
  sharedInUse(tenantId: number): boolean {
    if (this.db.prepare('SELECT 1 FROM agent_setting JOIN connection c ON c.id = auth_connection_id WHERE c.tenant_id = ?').get(tenantId)) return true
    const rows = this.db.prepare("SELECT * FROM connection WHERE tenant_id = ? AND shared = 1").all(tenantId) as unknown as StoredConnection[]
    return rows.some(row => this.decode(row, tenantId).usedByOtherTenants > 0)
  }

  dataSkill(): (DataSkillConfig & { version: number }) | undefined {
    const active = this.studioConnections().filter(c => c.config.enabled)
    if (active.length > 1) throw conflict('只能启用一个 DataSkill Studio 连接')
    return active[0] ? { ...active[0].config, version: active[0].version } : undefined
  }

  publicView(connection: Connection) {
    if (connection.kind !== 'DATASKILL') return connection
    const { serviceToken, ...config } = connection.config as DataSkillConfig
    return { ...connection, config: { ...config, serviceToken: '' },
      hasServiceToken: !!serviceToken, serviceTokenSha256: createHash('sha256').update(serviceToken).digest('hex') }
  }

  save(tenantId: number, id: number | undefined, input: JsonObject, actor: ConnectionActor = { platformAdmin: false }): Connection {
    const kind = choice(input, 'kind', '连接类型', ['EXTERNAL_AUTH', 'XINGCHEN', 'DATASKILL'] as const)
    const name = text(input, 'name', '连接名称', { max: 100 })
    const requestedShare = flag(input, 'shared', '共享给各租户', false)
    // The Studio entry /open/dataskill/* is one for the whole platform.
    if (kind === 'DATASKILL' && tenantId !== DEFAULT_TENANT) throw bad('DataSkill Studio 连接只能在默认空间配置')
    return transaction(this.db, () => {
      const current = id === undefined ? undefined : this.get(tenantId, id)
      if (current && current.kind !== kind) throw bad('已有连接不能改变类型')
      // A shared verifier receives every tenant's caller credentials, a shared platform their API keys and staff codes:
      // only platform administrators may point them elsewhere.
      if (current?.shared && !actor.platformAdmin) throw forbidden('共享的连接只能由平台管理员修改')
      const shared = actor.platformAdmin ? requestedShare : current?.shared ?? false
      if (!actor.platformAdmin && requestedShare !== shared) throw forbidden('只有平台管理员可以设置共享')
      if (shared && kind === 'DATASKILL') throw bad('DataSkill Studio 连接不能共享')
      if (current?.shared && !shared && current.usedByOtherTenants) throw conflict('其他租户正在使用这个连接，请先让它们更换连接，再取消共享')
      if (current?.shared && !shared && this.agentBinding(current.id) !== undefined) throw conflict('「Agent 管理」正在使用这个身份服务，请先更换，再取消共享')
      if (current && integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== current.version) throw conflict('连接已被修改，请重新载入')
      const config = kind === 'EXTERNAL_AUTH' ? validateExternalAuth(input.config)
        : kind === 'XINGCHEN' ? validatePlatform(input.config)
        : validateDataSkill(input.config, current?.config as DataSkillConfig | undefined)
      if (kind === 'DATASKILL') {
        const studio = config as DataSkillConfig
        if (!this.auth(tenantId, studio.authConnectionId).bindings.some(b => b.name === studio.staffCodeBinding && b.type === 'string')) {
          throw bad('工号必须选择 UAP 身份服务中 string 类型的映射')
        }
        if (studio.enabled && this.studioConnections().some(c => c.id !== id && c.config.enabled)) {
          throw conflict('已有启用的 DataSkill Studio 连接，请先停用原连接')
        }
        if (studio.enabled && Object.values(studio.accessPolicies ?? {}).some(policy => policy.enabled)
          && !this.db.prepare(`SELECT 1 FROM staff_directory WHERE snapshot_version > 0
            AND tenant_id = coalesce((SELECT directory_tenant_id FROM tenant WHERE id = ?), ?)`).get(tenantId, tenantId)) throw bad('请先成功同步人员目录，再启用受控的 Studio 入口')
      }
      if (this.db.prepare('SELECT 1 FROM connection WHERE tenant_id = ? AND name = ? AND id IS NOT ?').get(tenantId, name, id ?? null)) throw conflict('连接名称已存在')
      const at = now()
      const encoded = encrypt(this.config.secretKey, stringify(config))
      if (id === undefined) {
        const result = this.db.prepare('INSERT INTO connection (tenant_id, kind, name, config, shared, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(tenantId, kind, name, encoded, shared ? 1 : 0, at, at)
        return this.get(tenantId, Number(result.lastInsertRowid))
      }
      if (kind === 'EXTERNAL_AUTH') this.checkBindings(id, current!.config as ExternalAuthConfig, config as ExternalAuthConfig)
      this.db.prepare('UPDATE connection SET name = ?, config = ?, shared = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(name, encoded, shared ? 1 : 0, at, id)
      return this.get(tenantId, id)
    })
  }

  private checkBindings(id: number, previous: ExternalAuthConfig, next: ExternalAuthConfig) {
    for (const studio of this.studioConnections().filter(c => c.config.authConnectionId === id)) {
      if (!next.bindings.some(b => b.name === studio.config.staffCodeBinding && b.type === 'string')) {
        throw conflict(`工号映射正在被 DataSkill Studio 连接「${studio.name}」使用，不能删除或修改类型`)
      }
    }
    const agentBinding = this.agentBinding(id)
    if (agentBinding !== undefined && !next.bindings.some(b => b.name === agentBinding && b.type === 'string')) {
      throw conflict('工号映射正在被「Agent 管理」使用，不能删除或修改类型')
    }
    const used = this.db.prepare('SELECT mode, sql_text, xingchen, access_policy FROM api WHERE auth_connection_id = ?').all(id) as
      { mode: string; sql_text: string | null; xingchen: string | null; access_policy: string }[]
    for (const api of used) {
      const names = api.mode === 'REALTIME' ? parseSql(api.sql_text!).names
        : api.mode === 'XINGCHEN' && api.xingchen ? [(parse(decrypt(this.config.secretKey, api.xingchen)) as JsonObject).staffCodeBinding] : []
      const policy = JSON.parse(api.access_policy)
      // The caller's staff number mapping is used by authorization and to read directory fields.
      if (policy.enabled || names.some(name => typeof name === 'string' && name.startsWith(STAFF_PARAM_PREFIX))) names.push(policy.staffBinding)
      for (const binding of previous.bindings.filter(binding => names.includes(binding.name))) {
        if (!next.bindings.some(item => item.name === binding.name && item.type === binding.type)) {
          throw conflict(`身份字段 ${binding.name} 正被 API 使用，不能删除或修改类型；请先调整关联 API`)
        }
      }
    }
  }

  remove(tenantId: number, id: number, actor: ConnectionActor = { platformAdmin: false }) {
    const connection = this.get(tenantId, id)
    if (connection.shared && !actor.platformAdmin) throw forbidden('共享的连接只能由平台管理员删除')
    if (connection.usedByOtherTenants) throw conflict('其他租户正在使用这个连接，请先让它们更换连接')
    if (connection.activeIntegration) throw conflict('请先停用 DataSkill Studio 反馈入口，再删除连接')
    if (connection.usedByConnections.length) throw conflict('连接正在被 DataSkill Studio 使用，请先更换身份服务连接')
    if (this.agentBinding(id) !== undefined) throw conflict('「Agent 管理」正在使用这个身份服务，请先更换')
    if (connection.usedBy.length) throw conflict('连接正在被 API 使用，请先更换这些 API 的连接')
    this.db.prepare('DELETE FROM connection WHERE id = ?').run(id)
  }
}
