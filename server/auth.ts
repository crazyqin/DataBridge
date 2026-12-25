import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { now, transaction, type Db } from './db.ts'
import { bad, conflict, forbidden, HttpError, notFound, unauthorized } from './errors.ts'
import { flag, integer, text } from './input.ts'
import type { JsonObject } from './json.ts'
import { DEFAULT_TENANT, unadministered } from './tenants.ts'

const SESSION_IDLE_MS = 4 * 60 * 60 * 1000
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_FAILURES = 10

function scryptAsync(password: string, salt: Buffer, length: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, length, options, (error, key) => error ? reject(error) : resolve(key)))
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scryptAsync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, N, r, p, salt, hash] = stored.split('$')
  if (algorithm !== 'scrypt' || !hash) return false
  const expected = Buffer.from(hash, 'base64')
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 })
  return timingSafeEqual(actual, expected)
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

interface Session { username: string; expires: number }

export interface User {
  username: string; platformAdmin: boolean; createdAt: string; updatedAt: string; lastLoginAt: string | null
  /** 统一工号: the staff number the identity service knows the person by; agents act as the account it belongs to. */
  staffNo: string | null
  tenants: { code: string; name: string; role: string }[]
}
const userSummary = `SELECT username, platform_admin = 1 AS platformAdmin, created_at AS createdAt, updated_at AS updatedAt,
  last_login_at AS lastLoginAt, staff_no AS staffNo FROM admin`
const USERNAME = /^[\p{L}\p{N}_.@-]+$/u

function newPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 12 || value.length > 200) throw bad('密码长度需在 12 到 200 个字符之间')
  return value
}

export interface NewAccount { username: string; passwordHash: string; platformAdmin: boolean; staffNo?: string | null }

/** Kept as text, exactly as the identity service returns it: 00123 and 123 are different people. */
function staffNumber(input: JsonObject): string | null {
  return text(input, 'staffNo', '统一工号', { max: 64, optional: true, pattern: /^[^\s\x00-\x1f\x7f]+$/ }) || null
}

/** Inserts a prepared account; usernames are unique regardless of case. */
export function insertAccount(db: Db, account: NewAccount) {
  if (db.prepare('SELECT 1 FROM admin WHERE username = ? COLLATE NOCASE').get(account.username)) throw conflict('用户名已存在')
  const staffNo = account.staffNo ?? null
  if (staffNo !== null && db.prepare('SELECT 1 FROM admin WHERE staff_no = ?').get(staffNo)) throw conflict('该统一工号已绑定其他账号')
  const time = now()
  db.prepare('INSERT INTO admin (username, password_hash, platform_admin, staff_no, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(account.username, account.passwordHash, account.platformAdmin ? 1 : 0, staffNo, time, time)
}

interface ApiKey {
  id: number; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; version: number; apiIds: number[]
}
const keySummary = 'SELECT id, name, prefix, created_at AS createdAt, last_used_at AS lastUsedAt, version FROM api_key'

export class Auth {
  private readonly sessions = new Map<string, Session>()
  /** Failed logins by client address, counted per account name. */
  private readonly failures = new Map<string, { since: number; counts: Map<string, number> }>()
  private readonly db: Db
  private readonly config: Config
  private readonly initialPasswordFile: string
  private dummyHash = ''

  constructor(db: Db, config: Config) {
    this.db = db
    this.config = config
    this.initialPasswordFile = join(config.dataDir, 'initial-admin-password')
  }

  /** Creates the admin account on first start; without ADMIN_PASSWORD a random one is written to the data dir. */
  async bootstrap(): Promise<string | undefined> {
    this.dummyHash = await hashPassword(randomBytes(16).toString('hex'))
    if (this.db.prepare('SELECT 1 FROM admin').get()) return undefined
    const password = this.config.adminPassword ?? randomBytes(12).toString('base64url')
    const time = now()
    const hash = await hashPassword(password)
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO admin (username, password_hash, platform_admin, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
        .run(this.config.adminUsername, hash, time, time)
      this.db.prepare("INSERT INTO tenant_member (tenant_id, username, role, created_at) VALUES (?, ?, 'ADMIN', ?)")
        .run(DEFAULT_TENANT, this.config.adminUsername, time)
    })
    if (this.config.adminPassword) return undefined
    writeFileSync(this.initialPasswordFile, password + '\n', { mode: 0o600 })
    return this.initialPasswordFile
  }

  async login(username: string, password: string, client: string): Promise<string> {
    const failure = this.failures.get(client)
    const current = failure && Date.now() - failure.since < LOGIN_WINDOW_MS ? failure : { since: Date.now(), counts: new Map<string, number>() }
    if ([...current.counts.values()].reduce((sum, count) => sum + count, 0) >= LOGIN_MAX_FAILURES) throw new HttpError(429, '登录失败次数过多，请 15 分钟后再试')
    // Count the attempt before the slow password check, so parallel guesses cannot share one stale count.
    this.failures.set(client, current)
    current.counts.set(username, (current.counts.get(username) ?? 0) + 1)
    const stored = () => this.db.prepare('SELECT password_hash FROM admin WHERE username = ?').get(username) as { password_hash: string } | undefined
    const row = stored()
    // Always run scrypt so response time does not reveal whether the username exists.
    const valid = await verifyPassword(password, row?.password_hash ?? this.dummyHash) && row !== undefined
    // A password changed or an account deleted during the check signed out the sessions there were; this must not add one.
    if (!valid || stored()?.password_hash !== row.password_hash) throw unauthorized('账号或密码错误')
    // Only this account's count: signing in to one's own must not allow more guesses at another.
    current.counts.delete(username)
    this.db.prepare('UPDATE admin SET last_login_at = ? WHERE username = ?').run(now(), username)
    const token = randomBytes(32).toString('base64url')
    this.sessions.set(token, { username, expires: Date.now() + SESSION_IDLE_MS })
    return token
  }

  /** Returns the username for a live session and extends it. */
  session(token: string | undefined): string | undefined {
    const session = token ? this.sessions.get(token) : undefined
    if (!session) return undefined
    if (session.expires < Date.now()) {
      this.sessions.delete(token!)
      return undefined
    }
    session.expires = Date.now() + SESSION_IDLE_MS
    return session.username
  }

  logout(token: string | undefined) {
    if (token) this.sessions.delete(token)
  }

  prune() {
    const time = Date.now()
    for (const [token, session] of this.sessions) if (session.expires < time) this.sessions.delete(token)
    for (const [client, failure] of this.failures) if (time - failure.since > LOGIN_WINDOW_MS) this.failures.delete(client)
  }

  async changePassword(username: string, current: unknown, next: unknown) {
    if (typeof current !== 'string' || typeof next !== 'string') throw bad('请输入当前密码和新密码')
    newPassword(next)
    const row = this.db.prepare('SELECT password_hash FROM admin WHERE username = ?').get(username) as { password_hash: string } | undefined
    if (!row) throw unauthorized()
    if (!await verifyPassword(current, row.password_hash)) throw bad('当前密码不正确')
    if (current === next) throw bad('新密码不能与当前密码相同')
    const hash = await hashPassword(next)
    const changed = this.db.prepare('UPDATE admin SET password_hash = ?, updated_at = ? WHERE username = ? AND password_hash = ?')
      .run(hash, now(), username, row.password_hash)
    if (changed.changes !== 1) throw conflict('密码已被同时修改，请重试')
    this.signOutUser(username)
  }

  /** Ends the user's sessions; the initial password file is stale once its account changes. */
  private signOutUser(username: string) {
    for (const [token, session] of this.sessions) if (session.username === username) this.sessions.delete(token)
    if (username === this.config.adminUsername && existsSync(this.initialPasswordFile)) unlinkSync(this.initialPasswordFile)
  }

  private user(row: Omit<User, 'platformAdmin' | 'tenants'> & { platformAdmin: number }): User {
    const tenants = this.db.prepare(`SELECT t.code, t.name, m.role FROM tenant_member m JOIN tenant t ON t.id = m.tenant_id
      WHERE m.username = ? AND t.status != 'DELETING' ORDER BY t.id`).all(row.username) as User['tenants']
    return { ...row, platformAdmin: row.platformAdmin === 1, tenants }
  }

  listUsers(): User[] {
    return (this.db.prepare(userSummary + ' ORDER BY created_at, username').all() as unknown as Parameters<Auth['user']>[0][]).map(row => this.user(row))
  }

  private getUser(username: string): User {
    const row = this.db.prepare(userSummary + ' WHERE username = ?').get(username) as unknown as Parameters<Auth['user']>[0] | undefined
    if (!row) throw notFound('用户不存在，请刷新列表')
    return this.user(row)
  }

  /** Checks a new account and hashes its password; the caller inserts it, possibly together with other changes. */
  async prepareUser(input: JsonObject): Promise<NewAccount> {
    const username = text(input, 'username', '用户名', { max: 50, pattern: USERNAME })
    const platformAdmin = flag(input, 'platformAdmin', '平台管理员', false)
    const staffNo = staffNumber(input)
    const passwordHash = await hashPassword(newPassword(input.password))
    return { username, passwordHash, platformAdmin, staffNo }
  }

  /** The account a staff number belongs to. Usernames are never tried instead: one may look like another's number. */
  accountOf(staffNo: string): string | undefined {
    return (this.db.prepare('SELECT username FROM admin WHERE staff_no = ?').get(staffNo) as { username: string } | undefined)?.username
  }

  /** Binds an account to a staff number, or with an empty one unbinds it. updated_at stays: the pages show it as the password's. */
  setStaffNo(username: string, input: JsonObject): User {
    const staffNo = staffNumber(input)
    return transaction(this.db, () => {
      this.getUser(username)
      const owner = staffNo === null ? undefined : this.accountOf(staffNo)
      if (owner !== undefined && owner !== username) throw conflict(`统一工号 ${staffNo} 已绑定账号「${owner}」`)
      this.db.prepare('UPDATE admin SET staff_no = ? WHERE username = ?').run(staffNo, username)
      return this.getUser(username)
    })
  }

  async createUser(input: JsonObject): Promise<User> {
    const account = await this.prepareUser(input)
    insertAccount(this.db, account)
    return this.getUser(account.username)
  }

  /** Grants or withdraws platform administration; nobody withdraws their own, so one administrator always remains. */
  setPlatformAdmin(actor: string, username: string, input: JsonObject): User {
    const platformAdmin = flag(input, 'platformAdmin', '平台管理员', false)
    if (actor === username && !platformAdmin) throw bad('不能取消自己的平台管理员身份')
    return transaction(this.db, () => {
      // Two administrators withdrawing each other at once must not leave nobody to administer the platform.
      if (!this.db.prepare('SELECT 1 FROM admin WHERE username = ? AND platform_admin = 1').get(actor)) throw forbidden('需要平台管理员权限')
      if (this.db.prepare('UPDATE admin SET platform_admin = ?, updated_at = ? WHERE username = ?')
        .run(platformAdmin ? 1 : 0, now(), username).changes === 0) throw notFound('用户不存在，请刷新列表')
      return this.getUser(username)
    })
  }

  /** Sets another user's password, e.g. when they forgot it; your own goes through changePassword. */
  async resetPassword(actor: string, username: string, password: unknown) {
    if (actor === username) throw bad('请在账号菜单中修改自己的密码')
    const hash = await hashPassword(newPassword(password))
    const changed = this.db.prepare('UPDATE admin SET password_hash = ?, updated_at = ? WHERE username = ?').run(hash, now(), username)
    if (changed.changes === 0) throw notFound('用户不存在，请刷新列表')
    this.signOutUser(username)
  }

  deleteUser(actor: string, username: string) {
    if (actor === username) throw bad('不能删除当前登录的用户')
    // Two users deleting each other at once must not leave nobody able to sign in.
    transaction(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM admin WHERE username = ?').get(actor)) throw unauthorized()
      const tenants = (this.db.prepare('SELECT tenant_id FROM tenant_member WHERE username = ?').all(username) as { tenant_id: number }[])
        .map(row => row.tenant_id)
      if (this.db.prepare('DELETE FROM admin WHERE username = ?').run(username).changes === 0) throw notFound('用户不存在，请刷新列表')
      // Deleting the account removes its memberships, which may not leave a tenant without an administrator either.
      const orphaned = unadministered(this.db, tenants)
      if (orphaned.length) {
        throw conflict(`该账号是租户${orphaned.map(name => `「${name}」`).join('、')}唯一的管理员，请先在这些租户的「成员」页指定其他管理员，再删除账号`)
      }
    })
    this.signOutUser(username)
  }

  listKeys(tenantId: number): ApiKey[] {
    const keys = this.db.prepare(keySummary + ' WHERE tenant_id = ? ORDER BY id DESC').all(tenantId) as unknown as Omit<ApiKey, 'apiIds'>[]
    const access = this.db.prepare(`SELECT key_id, api_id FROM api_key_access
      WHERE key_id IN (SELECT id FROM api_key WHERE tenant_id = ?) ORDER BY api_id`).all(tenantId) as { key_id: number; api_id: number }[]
    const grants = new Map<number, number[]>()
    for (const row of access) {
      const ids = grants.get(row.key_id) ?? []
      ids.push(row.api_id)
      grants.set(row.key_id, ids)
    }
    return keys.map(key => ({ ...key, apiIds: grants.get(key.id) ?? [] }))
  }

  /** A key of the tenant; another tenant's is reported as missing. */
  private getKey(tenantId: number, id: number): ApiKey {
    const key = this.db.prepare(keySummary + ' WHERE id = ? AND tenant_id = ?').get(id, tenantId) as unknown as Omit<ApiKey, 'apiIds'> | undefined
    if (!key) throw notFound('调用密钥不存在，请刷新列表')
    const rows = this.db.prepare('SELECT api_id FROM api_key_access WHERE key_id = ? ORDER BY api_id').all(id) as { api_id: number }[]
    return { ...key, apiIds: rows.map(row => row.api_id) }
  }

  private keySettings(tenantId: number, input: JsonObject) {
    const name = text(input, 'name', '调用方名称', { max: 100 })
    const ids = input.apiIds
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)) {
      throw bad('授权接口必须是有效 ID 数组，最多 1000 个；空数组表示不允许调用任何接口')
    }
    const apiIds = [...new Set(ids as number[])].sort((a, b) => a - b)
    for (const id of apiIds) {
      const api = this.db.prepare('SELECT auth FROM api WHERE id = ? AND tenant_id = ?').get(id, tenantId)
      if (!api) throw bad('部分授权接口已不存在，请刷新后重新选择')
      if (api.auth !== 'API_KEY') throw bad('只能授权访问方式为 API Key 的接口，请刷新后重新选择')
    }
    return { name, apiIds }
  }

  private assignKey(id: number, apiIds: number[]) {
    this.db.prepare('DELETE FROM api_key_access WHERE key_id = ?').run(id)
    const insert = this.db.prepare('INSERT INTO api_key_access (key_id, api_id) VALUES (?, ?)')
    for (const apiId of apiIds) insert.run(id, apiId)
  }

  createKey(tenantId: number, input: JsonObject) {
    const key = `dbk_${randomBytes(24).toString('base64url')}`
    const prefix = key.slice(0, 10)
    return transaction(this.db, () => {
      const { name, apiIds } = this.keySettings(tenantId, input)
      const { lastInsertRowid } = this.db.prepare('INSERT INTO api_key (tenant_id, name, prefix, hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(tenantId, name, prefix, sha256(key), now())
      const id = Number(lastInsertRowid)
      this.assignKey(id, apiIds)
      return { ...this.getKey(tenantId, id), key }
    })
  }

  updateKey(tenantId: number, id: number, input: JsonObject) {
    return transaction(this.db, () => {
      const current = this.getKey(tenantId, id)
      if (integer(input, 'version', '版本号', 1, Number.MAX_SAFE_INTEGER) !== current.version) {
        throw conflict('调用密钥或授权接口已被修改，请重新打开编辑窗口')
      }
      const { name, apiIds } = this.keySettings(tenantId, input)
      this.db.prepare('UPDATE api_key SET name = ?, version = version + 1 WHERE id = ?').run(name, id)
      this.assignKey(id, apiIds)
      return this.getKey(tenantId, id)
    })
  }

  deleteKey(tenantId: number, id: number) {
    if (this.db.prepare('DELETE FROM api_key WHERE id = ? AND tenant_id = ?').run(id, tenantId).changes === 0) throw notFound()
  }

  authorizeKey(key: string | undefined, apiId: number): void {
    if (!key) throw unauthorized('API Key 无效')
    const row = this.db.prepare('SELECT id FROM api_key WHERE hash = ?').get(sha256(key)) as { id: number } | undefined
    if (!row) throw unauthorized('API Key 无效')
    if (!this.db.prepare('SELECT 1 FROM api_key_access WHERE key_id = ? AND api_id = ?').get(row.id, apiId)) {
      throw forbidden('API Key 无权访问此接口')
    }
    const time = now()
    const minuteAgo = new Date(Date.now() - 60_000).toISOString()
    this.db.prepare('UPDATE api_key SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
      .run(time, row.id, minuteAgo)
  }
}
