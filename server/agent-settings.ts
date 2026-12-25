import type { Connections } from './connections.ts'
import { now, transaction, type Db } from './db.ts'
import { bad, conflict, HttpError } from './errors.ts'
import type { AuthBinding, ExternalAuthConfig } from './external-auth.ts'
import { flag, integer, text } from './input.ts'
import type { JsonObject } from './json.ts'

/** The credential of an agent's owner: the token itself, without the prefix the identity service's own callers use. */
export const TELE_TOKEN_HEADER = 'X-Tele-Token'

interface SettingRow { enabled: number; auth_connection_id: number | null; staff_binding: string; version: number; updated_at: string | null }
export interface AgentVerifier { connectionId: number; config: ExternalAuthConfig; binding: AuthBinding }

/**
 * Whether agents may manage APIs (/agent/v1), and the identity service that tells who their owners are. The service
 * decides which account a call acts as, so only a shared connection will do: those are the platform administrators' to
 * change, while a tenant's own could be pointed at a server that returns any staff number.
 */
export class AgentSettings {
  private readonly db: Db
  private readonly connections: Connections
  constructor(db: Db, connections: Connections) { this.db = db; this.connections = connections }

  private row(): SettingRow {
    return this.db.prepare('SELECT * FROM agent_setting WHERE id = 1').get() as unknown as SettingRow
  }

  get() {
    const row = this.row()
    return { enabled: row.enabled === 1, authConnectionId: row.auth_connection_id, staffBinding: row.staff_binding, version: row.version,
      updatedAt: row.updated_at, connections: this.connections.sharedIdentities() }
  }

  /** The chosen service and staff number field, saved or not. */
  verifier(connectionId: number, staffBinding: string): AgentVerifier {
    const connection = this.connections.load(connectionId, 'EXTERNAL_AUTH')
    if (!connection.shared) throw bad('只能选择已共享给所有租户的身份服务：未共享的连接可由租户管理员修改，不能用来确认账号身份')
    const config = connection.config as ExternalAuthConfig
    const binding = config.bindings.find(item => item.name === staffBinding && item.type === 'string')
    if (!binding) throw bad('请选择身份服务中 string 类型的工号映射')
    return { connectionId, config, binding }
  }

  /** The service calls are verified by; 503 while agents are not admitted. */
  active(): AgentVerifier {
    const row = this.row()
    if (row.enabled !== 1 || row.auth_connection_id === null) throw new HttpError(503, 'Agent 管理接口尚未启用，请联系平台管理员')
    try {
      return this.verifier(row.auth_connection_id, row.staff_binding)
    } catch (error) {
      throw new HttpError(503, `Agent 管理的身份服务配置无效：${(error as Error).message}`)
    }
  }

  save(input: JsonObject) {
    const enabled = flag(input, 'enabled', '启用 Agent 管理', false)
    const connectionId = input.authConnectionId == null ? null : integer(input, 'authConnectionId', '身份服务连接', 1, Number.MAX_SAFE_INTEGER)
    const staffBinding = text(input, 'staffBinding', '工号映射', { max: 63, optional: true })
    if (enabled && connectionId === null) throw bad('请选择身份服务连接')
    transaction(this.db, () => {
      if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== this.row().version) throw conflict('设置已被修改，请刷新后再保存')
      if (connectionId !== null) this.verifier(connectionId, staffBinding)
      this.db.prepare(`UPDATE agent_setting SET enabled = ?, auth_connection_id = ?, staff_binding = ?, version = version + 1, updated_at = ? WHERE id = 1`)
        .run(enabled ? 1 : 0, connectionId, connectionId === null ? '' : staffBinding, now())
    })
    return this.get()
  }
}
