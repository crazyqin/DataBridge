import type { Api } from './apis.ts'
import type { AccessDecision } from './access.ts'
import { STATUS_CODES } from 'node:http'
import { AUTH_PREVIEW_BYTES, diagnosticPreview, maskCredential, plainDiagnostics } from './auth-diagnostics.ts'
import { isObject, parse, stringify, type Json, type JsonObject } from './json.ts'

export type CallStage = 'request' | 'routing' | 'access' | 'identity' | 'authorization' | 'query' | 'forward' | 'response' | 'stream'
export interface CallStreamSummary { bytes: number; events: number; lastEvent: string | null }

export interface CallRequestTrace {
  authorization?: AccessDecision
  method: string
  path: string
  status: number
  responseType: string | null
  headers: string
  headersTruncated: boolean
  query: string
  queryTruncated: boolean
  body: string | null
  bodyTruncated: boolean
  bodyNote: string | null
  // Optional for compatibility with previously persisted traces.
  url?: string
  urlTruncated?: boolean
  clientAddress?: string
  api?: Pick<Api, 'id' | 'name' | 'code' | 'path' | 'method' | 'mode' | 'auth' | 'version' | 'datasourceId' |
    'authConnectionId' | 'authConnectionName' | 'xingchenConnectionId' | 'xingchenConnectionName' | 'timeoutSeconds' | 'maxRows' | 'syncAt'> | null
  parameters?: string
  parametersTruncated?: boolean
  pagination?: { page: number; pageSize: number } | null
  steps?: { stage: CallStage; elapsedMs: number; ok: boolean }[]
  errorStage?: CallStage | null
  statusText?: string
  responseHeaders?: string
  responseHeadersTruncated?: boolean
  responseBody?: string | null
  responseBodyTruncated?: boolean
  responseBodyNote?: string | null
  responseBytes?: number
  stream?: CallStreamSummary
  sql?: SqlTrace
  queryTiming?: QueryCallTiming
}

/**
 * Where a realtime query's time went, in milliseconds, to tell a slow database from a full connection pool or slow
 * processing in DataBridge. Sending the response is not included: the call is logged when the response is handed over.
 */
export interface QueryCallTiming {
  /** The tenant's realtime calls running, and its limit, when this one asked for a slot (null: it needed none). */
  slots: { active: number; limit: number } | null
  /** Getting a pooled connection: waiting for a free one, or opening one (newConnection). */
  acquireMs: number
  newConnection: boolean
  pool: { total: number; idle: number; waiting: number; max: number } | null
  executeMs: number
  readMs: number
  convertMs: number
  /** Turning the rows into the response. */
  serializeMs: number
  /** The request ID of the identical call whose result this one took (it ran no query of its own). */
  joined: string | null
}

/**
 * An SQL API call: the whole statement (the body preview is cut at 8 KiB) and how it ran; never the result rows.
 * The statement and PostgreSQL's message can quote data, so only tenant administrators see them (see withoutStatement).
 */
export interface SqlTrace {
  text: string | null
  maxRows: number | null
  staffNo: string | null
  datasourceId: number | null
  queuedMs: number | null
  executionMs: number | null
  columns: string[] | null
  truncated: boolean | null
  sqlstate: string | null
  // Optional for traces written by 2.1.0.
  truncatedBy?: 'rows' | 'bytes' | null
  bytes?: number | null
  message?: string | null
  position?: number | null
  /** Set on the copy shown to someone who may not see the statement. */
  hidden?: boolean
}

const HIDDEN_NOTE = '自助 SQL 的请求内容只有租户管理员可以查看'

/**
 * A call's trace as shown to a tenant member: the request of an SQL API (query string, body, statement) and
 * PostgreSQL's message are left out, because a statement and the database's errors can quote business data.
 * The response preview is reduced the same way: 2.1.0 stored the database's whole error report in it.
 */
export function withoutStatement(trace: CallRequestTrace): CallRequestTrace {
  if (trace.api?.mode !== 'SQL') return trace
  const response = reducedResponse(trace.responseBody ?? null)
  return { ...trace, query: '', queryTruncated: false, body: null, bodyTruncated: false, bodyNote: HIDDEN_NOTE,
    responseBody: response, responseBodyTruncated: false,
    responseBodyNote: response === null && trace.responseBody != null ? HIDDEN_NOTE : trace.responseBodyNote,
    ...(trace.url ? { url: trace.url.replace(/\?.*$/, '') } : {}),
    ...(trace.sql ? { sql: { ...trace.sql, text: null, message: null, hidden: true } } : {}) }
}

/**
 * An error response of an SQL API with only what describes the failure: code, message, request ID and of the
 * database's report the SQLSTATE and position. Anything else, including a preview cut short, is not shown.
 */
function reducedResponse(body: string | null): string | null {
  if (body === null) return null
  let value: Json
  try {
    value = parse(body)
  } catch {
    return null
  }
  if (!isObject(value) || typeof value.code !== 'number' || value.code === 0) return null
  const failure = isObject(value.error) ? { sqlstate: value.error.sqlstate ?? null, position: value.error.position ?? null } : undefined
  return JSON.stringify({ code: value.code, message: value.message ?? null, request_id: value.request_id ?? null,
    ...(failure ? { error: failure } : {}) }, null, 2)
}

/**
 * The formatted preview of a {code, message, data, meta} response, without formatting the whole response:
 * once the compact JSON of the rows shown reaches the preview size, the formatted text up to the limit is
 * the same as for all rows.
 */
export function dataPreview(rows: Json[], meta: Json): { text: string; truncated: boolean } {
  const shown: Json[] = []
  let size = 0
  for (const row of rows) {
    if (size >= AUTH_PREVIEW_BYTES) break
    shown.push(row)
    size += JSON.stringify(row).length
  }
  return diagnosticPreview(JSON.stringify({ code: 0, message: 'success', data: shown, meta }, null, 2))
}

const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key']
const UNMATCHED_NOTE = '未匹配到启用的接口，不记录请求内容'
const FORMATTED_BODY_BYTES = 16 * 1024
const LARGE_BODY_NOTE = '请求体超过 16 KiB，以下为未格式化的原文预览'

/**
 * Capture caller inputs and responses with original values and bounded previews.
 * Credential headers are masked. Without recordContent (requests that match no API) only the URL is kept,
 * so anonymous traffic cannot fill the log with large previews.
 */
export function callDiagnostics(request: Request, api?: Api, clientAddress = 'unknown', recordContent = true) {
  const credentials = [...CREDENTIAL_HEADERS, api?.externalAuth?.inputHeader.toLowerCase()]
  const headers = Object.fromEntries([...request.headers].map(([name, value]) =>
    [name, credentials.includes(name) ? maskCredential(value) : value]))
  const headerPreview = recordContent ? plainDiagnostics.body(stringify(headers)) : { text: '', truncated: false }
  const url = new URL(request.url)
  const query = Object.fromEntries([...new Set(url.searchParams.keys())].map(name => {
    const values = url.searchParams.getAll(name)
    return [name, values.length === 1 ? values[0] : values]
  }))
  const queryPreview = recordContent ? plainDiagnostics.body(stringify(query)) : { text: '', truncated: false }
  const address = diagnosticPreview(request.url)
  const trace: CallRequestTrace = {
    method: request.method, path: url.pathname.slice(0, 2000), url: address.text, urlTruncated: address.truncated,
    status: 500, responseType: null,
    headers: headerPreview.text, headersTruncated: headerPreview.truncated,
    query: queryPreview.text, queryTruncated: queryPreview.truncated,
    body: null, bodyTruncated: false, bodyNote: !recordContent ? UNMATCHED_NOTE : request.method === 'POST' ? '请求体未读取' : null,
    clientAddress: clientAddress.slice(0, 200), api: api ? {
      id: api.id, name: api.name, code: api.code, path: api.path, method: api.method,
      mode: api.mode, auth: api.auth, version: api.version, datasourceId: api.datasourceId,
      authConnectionId: api.authConnectionId, authConnectionName: api.authConnectionName,
      xingchenConnectionId: api.xingchenConnectionId, xingchenConnectionName: api.xingchenConnectionName,
      timeoutSeconds: api.timeoutSeconds, maxRows: api.maxRows, syncAt: api.syncAt,
    } : null,
    steps: [], errorStage: null, responseBody: null, responseBodyTruncated: false, responseBodyNote: '未记录响应正文',
  }
  let stage: CallStage = 'request', stageStarted = performance.now(), finished = false
  /** For large responses whose preview was made without formatting the whole body (see dataPreview). */
  const captureResponsePreview = (preview: { text: string; truncated: boolean }, bytes: number) => {
    trace.responseBody = preview.text; trace.responseBodyTruncated = preview.truncated
    trace.responseBodyNote = null; trace.responseBytes = bytes
  }
  return {
    trace,
    error: (message: string) => message.slice(0, 2000),
    captureBody(raw: string) {
      if (!recordContent) return
      // Captured before the caller is verified. Formatting parses the whole body, which costs about a second per
      // 2 MB of numbers, so only bodies that fit a formatted preview are formatted; the query parses the rest later.
      if (Buffer.byteLength(raw, 'utf8') > FORMATTED_BODY_BYTES) {
        const preview = diagnosticPreview(raw)
        trace.body = preview.text; trace.bodyTruncated = preview.truncated; trace.bodyNote = LARGE_BODY_NOTE
        return
      }
      const preview = plainDiagnostics.body(raw)
      trace.body = preview.text; trace.bodyTruncated = preview.truncated; trace.bodyNote = null
      try { if (raw.trim()) parse(raw) } catch { trace.bodyNote = '请求体不是有效的 JSON，以下为原文预览' }
    },
    stage(next: CallStage) {
      if (finished) return
      trace.steps!.push({ stage, elapsedMs: Math.round(performance.now() - stageStarted), ok: true })
      stage = next; stageStarted = performance.now()
    },
    finish(failed: boolean) {
      if (finished) return
      trace.steps!.push({ stage, elapsedMs: Math.round(performance.now() - stageStarted), ok: !failed })
      trace.errorStage = failed ? stage : null
      finished = true
    },
    parameters(input: JsonObject, page?: number, pageSize?: number) {
      const preview = plainDiagnostics.body(stringify(input))
      trace.parameters = preview.text; trace.parametersTruncated = preview.truncated
      trace.pagination = page !== undefined && pageSize !== undefined ? { page, pageSize } : null
    },
    captureResponseBody(raw: string) {
      captureResponsePreview(plainDiagnostics.body(raw), Buffer.byteLength(raw))
    },
    captureResponsePreview,
    /** Records the size of a response whose content must stay out of the log. */
    omitResponseBody(note: string, bytes: number) {
      trace.responseBody = null; trace.responseBodyTruncated = false; trace.responseBodyNote = note; trace.responseBytes = bytes
    },
    captureResponse(response: Response) {
      trace.status = response.status; trace.statusText = response.statusText || STATUS_CODES[response.status] || ''
      trace.responseType = response.headers.get('content-type')
      const preview = plainDiagnostics.body(stringify(Object.fromEntries(response.headers)))
      trace.responseHeaders = preview.text; trace.responseHeadersTruncated = preview.truncated
      if (trace.responseType?.startsWith('text/event-stream')) trace.responseBodyNote = 'SSE 流式响应：记录接收字节数、已识别事件和结束状态，不缓存完整正文'
      if (request.method === 'HEAD') {
        trace.responseBody = null; trace.responseBodyTruncated = false; trace.responseBytes = 0
        trace.responseBodyNote = 'HEAD 请求不返回响应正文'
      }
    },
    captureStream(summary: CallStreamSummary) {
      trace.stream = { ...summary, lastEvent: summary.lastEvent && summary.lastEvent.slice(0, 80) }
      trace.responseBytes = summary.bytes
    },
  }
}
