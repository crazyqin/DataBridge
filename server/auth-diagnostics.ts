import { isObject, parse, type Json } from './json.ts'
import type { AuthHeaderValue, ExternalAuthConfig } from './external-auth.ts'

export interface ExternalAuthTrace {
  redacted?: boolean
  /** Logs before 2.2.3: original values except the credential and secret headers sent to the identity service. */
  credentialsMasked?: boolean
  /**
   * The reader may see the outcome only (outcomeOnly): request, response and checks are withheld, not missing. Pages
   * decide by this, not by request being null, which also means the request was never sent.
   */
  detailsHidden?: boolean
  at: string
  elapsedMs: number
  ok: boolean
  error: string | null
  detail: string | null
  request: { method: string; url: string; headers: Record<string, string>; body: string | null; truncated: boolean } | null
  response: { status: number; statusText: string; headers: Record<string, string>; body: string | null; truncated: boolean } | null
  checks: { path: string; expected: Json; actual: Json | null; exists: boolean; matched: boolean }[]
  /**
   * Call logs only: the tenant that owned the identity service, and the connection, when the call was made. Who may
   * read the details follows from it, whatever happens to the connection or its sharing later. Absent before 2.2.2.
   */
  ownerTenantId?: number
  connectionId?: number
}

/**
 * A verification through an identity service another tenant shares: the outcome without its address, headers or
 * responses, which belong to the sharing tenant.
 */
export function outcomeOnly(trace: ExternalAuthTrace, detail = '身份服务由其他租户共享，请求和响应详情仅平台管理员测试时可见'): ExternalAuthTrace {
  return { at: trace.at, elapsedMs: trace.elapsedMs, ok: trace.ok, error: trace.error, redacted: true, detailsHidden: true,
    detail, request: null, response: null, checks: [] }
}

/** For tenant members, who may use an identity service but not see its address, headers or responses. */
export const MEMBER_OUTCOME = '身份服务的请求和响应详情只有租户管理员可以查看'
const SHARED_LOG_OUTCOME = '身份服务由其他租户共享，请求和响应详情只有平台管理员可以查看'

export interface LogReader { tenantId: number; role: 'ADMIN' | 'MEMBER'; platformAdmin: boolean }

/**
 * A logged verification as a reader may see it. Platform administrators see the details. Tenant administrators see
 * those of their tenant's own identity service, and the outcome of one another tenant shares; members see the
 * outcome only. Calls logged before 2.2.2 carry no owner: through a shared service they were stored as the outcome
 * only, so treating them as the tenant's own shows no more than was kept.
 */
export function logTraceFor(trace: ExternalAuthTrace, reader: LogReader): ExternalAuthTrace {
  if (reader.platformAdmin) return trace
  if (reader.role !== 'ADMIN') return outcomeOnly(trace, MEMBER_OUTCOME)
  if (trace.ownerTenantId !== undefined && trace.ownerTenantId !== reader.tenantId) return outcomeOnly(trace, SHARED_LOG_OUTCOME)
  return trace
}

export const AUTH_PREVIEW_BYTES = 8192
const MIN_SECRET = 6
const REDACTED = '[REDACTED]'
export const sensitiveName = (name: string) => /authorization|cookie|token|secret|password|passwd|credential|digest|signature|(?:api|service)[_-]?key/i.test(name)

export function diagnosticPreview(value: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value)
  return { text: new TextDecoder().decode(bytes.subarray(0, AUTH_PREVIEW_BYTES), { stream: true }), truncated: bytes.length > AUTH_PREVIEW_BYTES }
}

/** Hides a credential so stored logs cannot replay it; long values keep the 10-character prefix the key list shows. */
export function maskCredential(value: string): string {
  return value.length >= 24 ? `${value.slice(0, 10)}...${REDACTED}` : REDACTED
}

/** Call logs retain original values; only preview length and JSON formatting change. */
export const plainDiagnostics = {
  text: (value: string) => value,
  json: (value: Json, _name = '') => value,
  url: (value: string) => value,
  headers: (values: Headers, _request = false) => Object.fromEntries(values),
  body(value: string, _contentType = '') {
    try { value = JSON.stringify(parse(value), null, 2) } catch { /* Retain non-JSON content as received. */ }
    return diagnosticPreview(value)
  },
}

/** Redact before truncating or persisting; opaque configured signing values are never logged. */
export function authRedactor(config: ExternalAuthConfig | null, credential?: string, extraSecrets: string[] = []) {
  const secrets = new Set<string>()
  const hiddenHeaders = new Set<string>()
  const visibleValues = new Set(Object.entries(config?.headers ?? {}).filter(([name]) => !sensitiveName(name)).map(([, value]) => value))
  function secret(value: string | undefined) {
    // Values this short are masked where they stand (by header, field or parameter name), not wherever the same
    // characters occur: a one-digit credential would otherwise blank out every digit of phone numbers and IDs.
    if (!value || value.length < MIN_SECRET) return
    secrets.add(value)
    secrets.add(encodeURIComponent(value))
    secrets.add(new URLSearchParams({ v: value }).toString().slice(2))
    secrets.add(JSON.stringify(value).slice(1, -1))
  }
  function expression(value: AuthHeaderValue) {
    if (value.type === 'literal' && !visibleValues.has(value.value)) secret(value.value)
    if (value.type === 'digest') for (const part of value.parts) expression(part)
  }
  function collect(value: Json, name = '', depth = 0) {
    if (depth > 30) return
    if (sensitiveName(name) || name === config?.tokenName) {
      if (typeof value === 'string') secret(value)
      else if (typeof value === 'number' || JSON.isRawJSON(value)) secret(JSON.stringify(value))
    }
    if (Array.isArray(value)) for (const part of value) collect(part, name, depth + 1)
    else if (isObject(value)) for (const [key, part] of Object.entries(value)) collect(part, key, depth + 1)
  }
  secret(credential)
  for (const value of extraSecrets) secret(value)
  if (config) {
    const token = credential?.startsWith(config.inputPrefix) ? credential.slice(config.inputPrefix.length) : undefined
    secret(token)
    if (token) secret(config.tokenPrefix + token)
    if (config.tokenLocation === 'header') hiddenHeaders.add(config.tokenName.toLowerCase())
    for (const [name, value] of Object.entries(config.headers)) if (sensitiveName(name) || hiddenHeaders.has(name.toLowerCase())) secret(value)
    for (const [name, value] of Object.entries(config.dynamicHeaders ?? {})) {
      expression(value)
      if (value.type !== 'timestamp') hiddenHeaders.add(name.toLowerCase())
    }
    collect(config.body)
  }
  let secretCount = -1
  let secretPattern: RegExp | undefined
  function text(value: string): string {
    let result = value
    if (secretCount !== secrets.size) {
      const pattern = [...secrets].sort((a, b) => b.length - a.length)
        .map(item => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      secretPattern = pattern ? new RegExp(pattern, 'g') : undefined
      secretCount = secrets.size
    }
    if (secretPattern) result = result.replace(secretPattern, () => REDACTED)
    // Also cover truncated/non-JSON bodies and credential-bearing redirect URLs.
    result = result.replace(/(["']([^"'\r\n]+)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\r\n]+)/g,
      (match, prefix: string, name: string) => sensitiveName(name) ? prefix + JSON.stringify(REDACTED) : match)
    return result.replace(/([?&\s])([^=\s&]+)=([^&\s<]*)/g,
      (match, prefix: string, name: string) => sensitiveName(name) || name === config?.tokenName ? `${prefix}${name}=${REDACTED}` : match)
  }
  function json(value: Json, name = '', depth = 0): Json {
    if (sensitiveName(name) || name === config?.tokenName) return REDACTED
    if (depth > 30) return '[内容过深，已省略]'
    if (typeof value === 'string') return text(value)
    if ((typeof value === 'number' || JSON.isRawJSON(value)) && secrets.has(JSON.stringify(value))) return REDACTED
    if (Array.isArray(value)) return value.map(part => json(part, name, depth + 1))
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, json(part, key, depth + 1)]))
    return value
  }
  function url(value: string): string {
    try {
      const parsed = new URL(value, config?.url)
      for (const key of new Set(parsed.searchParams.keys())) {
        if (sensitiveName(key) || key === config?.tokenName) parsed.searchParams.set(key, REDACTED)
      }
      return text(parsed.toString())
    } catch { return text(value) }
  }
  function headers(values: Headers, request = false): Record<string, string> {
    if (request) for (const [name, value] of values) if (sensitiveName(name) || hiddenHeaders.has(name)) secret(value)
    return Object.fromEntries([...values].map(([name, value]) => [name,
      sensitiveName(name) || hiddenHeaders.has(name) ? REDACTED : name === 'location' ? url(value) : text(value),
    ]))
  }
  function body(value: string, contentType = ''): { text: string; truncated: boolean } {
    let safe: string
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const fields = new URLSearchParams(value)
      safe = [...fields].map(([name, part]) => `${name}=${sensitiveName(name) || name === config?.tokenName ? REDACTED : text(part)}`).join('&')
    } else {
      try { safe = JSON.stringify(json(parse(value)), null, 2) } catch { safe = text(value) }
    }
    return diagnosticPreview(safe)
  }
  return { text, json, url, headers, body, remember: (value: Json) => collect(value) }
}

/** Bounded reads, including chunked bodies and providers that omit Content-Length. */
export async function readAuthResponse(response: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = limit - size
      chunks.push(value.subarray(0, remaining))
      size += Math.min(value.byteLength, remaining)
      if (value.byteLength > remaining) { truncated = true; break }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

export function transportDetail(error: unknown): string {
  const details: string[] = []
  function visit(value: unknown, depth = 0) {
    if (!(value instanceof Error) || depth > 5) return
    const code = (value as Error & { code?: unknown }).code
    if (typeof code === 'string') details.push(code)
    if (value.message) details.push(value.message)
    if (value instanceof AggregateError) for (const part of value.errors) visit(part, depth + 1)
    visit(value.cause, depth + 1)
  }
  visit(error)
  return [...new Set(details)].join('；') || '未知连接或响应读取错误'
}
