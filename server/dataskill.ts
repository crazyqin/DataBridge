/** Fixed, authenticated forwarding. Task bodies never enter generic request diagnostics. */
import type { Config } from './config.ts'
import type { Connections } from './connections.ts'
import type { ExternalAuth } from './external-auth.ts'
import { bad, HttpError } from './errors.ts'
import { isObject, parse, stringify, type JsonObject } from './json.ts'
import { disabledPolicy, type AccessDecision } from './access.ts'
import type { Directory } from './directory.ts'
import type { StudioAction } from './dataskill-config.ts'
import { DEFAULT_TENANT } from './tenants.ts'

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const RESERVED = ['actor', 'staff_code', '_auth_staff_code', 'user_id', 'submitted_by_user_id', 'username', 'provider', 'request_id']

export class DataSkill {
  private active = 0
  private readonly config: Config
  private readonly connections: Connections
  private readonly auth: ExternalAuth
  private readonly directory: Directory
  constructor(config: Config, connections: Connections, auth: ExternalAuth, directory: Directory) {
    this.directory = directory
    this.config = config; this.connections = connections; this.auth = auth
  }

  async forward(request: Request, requestId: string, diagnostic?: (decision: AccessDecision) => void): Promise<Response> {
    const config = this.connections.dataSkill()
    if (!config) throw new HttpError(503, '请在连接管理中配置并启用 DataSkill Studio')
    const url = new URL(request.url)
    const path = url.pathname.replace(/^\/open\/dataskill\//, '')
    let target = ''
    if (request.method === 'POST' && ['feedback', 'skill-check'].includes(path)) target = path
    else if (request.method === 'GET' && new RegExp(`^feedback/${UUID}$`).test(path)) target = path + '/status'
    else if (request.method === 'POST' && new RegExp(`^feedback/${UUID}/withdraw$`).test(path)) target = path
    else if (request.method === 'GET' && new RegExp(`^skill-download/${UUID}$`).test(path)) target = path
    else throw new HttpError(404, '反馈接口不存在')
    if (url.search) throw bad('反馈接口不接受查询参数')
    // Studio connections exist only in the default tenant.
    const auth = this.connections.auth(DEFAULT_TENANT, config.authConnectionId)
    const binding = auth.bindings.find(b => b.name === config.staffCodeBinding && b.type === 'string')
    if (!binding) throw new HttpError(503, '反馈身份服务缺少 string 工号映射')
    const identity = await this.auth.verify({ ...auth, bindings: [binding] }, request.headers.get(auth.inputHeader) ?? undefined, undefined, { tenantId: DEFAULT_TENANT })
    const staff = identity[config.staffCodeBinding]
    if (typeof staff !== 'string' || !staff.trim() || staff.length > 64) throw new HttpError(502, '身份服务返回无效工号')
    const action: StudioAction = target.endsWith('/status') ? 'status' : target.endsWith('/withdraw') ? 'withdraw'
      : target.startsWith('skill-download/') ? 'skill-download' : target as StudioAction
    this.directory.authorize(DEFAULT_TENANT, { ...(config.accessPolicies?.[action] ?? disabledPolicy()), staffBinding: config.staffCodeBinding }, identity, config.version, diagnostic)
    let payload: JsonObject = {}
    if (request.method === 'POST') {
      const raw = await request.text()
      if (Buffer.byteLength(raw) > 512 * 1024) throw new HttpError(413, '反馈正文超过 512 KiB')
      try { const value = parse(raw || '{}'); if (!isObject(value)) throw new Error(); payload = value }
      catch { throw bad('反馈必须是 JSON 对象') }
      if (RESERVED.some(name => Object.hasOwn(payload, name))) throw bad('身份字段只能由 DataBridge 注入')
    }
    if (this.active >= this.config.maxConcurrentQueries) throw new HttpError(503, '反馈转发繁忙')
    this.active++
    const controller = new AbortController()
    const abort = () => controller.abort()
    request.signal.addEventListener('abort', abort, { once: true })
    if (request.signal.aborted) abort()
    const timer = setTimeout(abort, 60_000)
    let released = false
    const release = () => {
      if (released) return
      released = true
      clearTimeout(timer); request.signal.removeEventListener('abort', abort); this.active--
    }
    let streaming = false
    try {
      const response = await fetch(`${config.baseUrl}/api/integrations/databridge/${target}`, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: { Authorization: `Bearer ${config.serviceToken}`, 'Content-Type': 'application/json' },
        body: stringify({ actor: { provider: config.identityProvider, staff_code: staff }, request_id: requestId, payload }),
      })
      // An upstream service authentication failure is not the person's UAP expiry.
      if (response.status === 401 || response.status >= 500 || response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw new HttpError(502, 'Studio 集成服务暂不可用，请检查服务授权和连接')
      }
      const download = target.startsWith('skill-download/') && response.ok
      if (download) {
        // Streamed through, so a 64 MiB package is never held in memory; the slot and timeout last until it ends.
        const length = Number(response.headers.get('content-length'))
        if (!response.headers.get('content-type')?.startsWith('application/zip') || length > SKILL_MAX_BYTES || !response.body) {
          await response.body?.cancel()
          throw new HttpError(502, length > SKILL_MAX_BYTES ? 'Studio 响应超过大小限制' : 'Studio 未返回 Skill 压缩包')
        }
        streaming = true
        // A client that stops reading never pulls again: the slot is released at the deadline even then.
        controller.signal.addEventListener('abort', release, { once: true })
        return new Response(limited(response.body, SKILL_MAX_BYTES, release),
          { headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'private, no-store' } })
      }
      const maximum = 1024 * 1024
      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > maximum) throw new HttpError(502, 'Studio 响应超过大小限制')
            chunks.push(value)
          }
        } finally { await reader.cancel().catch(() => {}) }
      }
      const bytes = Buffer.concat(chunks)
      let result: JsonObject
      try { const value = parse(bytes.toString()); if (!isObject(value)) throw new Error(); result = value }
      catch { throw new HttpError(502, 'Studio 返回无效 JSON') }
      if (!response.ok) {
        // Never relay arbitrary exception bodies, validation inputs or internal URLs.
        const detail = isObject(result.detail) ? result.detail : {}
        const code = typeof detail.code === 'string' && /^[a-z_]{1,80}$/.test(detail.code) ? detail.code : 'studio_request_rejected'
        return new Response(JSON.stringify({ detail: { code }, request_id: requestId }), {
          status: response.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
      }
      return new Response(stringify(result), { status: response.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(controller.signal.aborted ? 504 : 502, 'Studio 转发超时或连接失败')
    } finally {
      if (!streaming) release()
    }
  }
}

const SKILL_MAX_BYTES = 64 * 1024 * 1024

/** Passes a body through, failing it once more than maximum bytes arrive; done runs exactly once at the end. */
function limited(body: ReadableStream<Uint8Array>, maximum: number, done: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let size = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) { done(); controller.close(); return }
        size += chunk.value.byteLength
        if (size > maximum) throw new HttpError(502, 'Studio 响应超过大小限制')
        controller.enqueue(chunk.value)
      } catch (error) {
        done()
        await reader.cancel().catch(() => {})
        controller.error(error)
      }
    },
    async cancel() {
      done()
      await reader.cancel().catch(() => {})
    },
  })
}
