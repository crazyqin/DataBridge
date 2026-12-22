// Reading the OpenAPI document the server generates (server/openapi.ts). Kept free of browser-side imports so that
// tests can check the text handed to agents.

export interface SchemaObject { type?: string; format?: string; description?: string; example?: unknown; maximum?: number; 'x-databridge-paging'?: boolean; properties?: Record<string, SchemaObject>; required?: string[]; items?: SchemaObject }
export interface Operation {
  operationId: string; summary: string; description: string; security: Record<string, string[]>[]
  'x-databridge-mode'?: 'REALTIME' | 'SNAPSHOT' | 'MANUAL' | 'XINGCHEN' | 'SQL'
  parameters?: { name: string; required: boolean; schema: SchemaObject; description?: string }[]
  requestBody?: { content: { 'application/json': { schema: SchemaObject } } }
  responses: Record<string, { description: string; content?: Record<string, { schema: SchemaObject }> }>
}
export interface SecurityScheme { name: string; description: string; 'x-databridge-prefix'?: string }
export interface Document {
  info: { title: string; version: string; description: string }; servers: { url: string }[]
  paths: Record<string, Record<string, Operation>>
  components: { securitySchemes: Record<string, SecurityScheme> }
}
export interface Entry { path: string; method: string; operation: Operation }
export interface Input { name: string; required: boolean; schema: SchemaObject; description?: string; place: string }
export interface Credential { kind: 'public' | 'apiKey' | 'identity'; label: string; header: string; prefix: string; description?: string }

export const entriesOf = (doc: Document): Entry[] => Object.entries(doc.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({ path, method: method.toUpperCase(), operation })))
export const findEntry = (doc: Document, path: string, method: string) =>
  entriesOf(doc).find(entry => entry.path === path && entry.method === method.toUpperCase())

export const typeOf = (schema: SchemaObject) => [schema.type, schema.format].filter(Boolean).join(' · ')

export function inputs(operation: Operation): Input[] {
  if (operation.parameters) return operation.parameters.map(item => ({ ...item, place: '查询参数' }))
  const schema = operation.requestBody?.content['application/json'].schema
  return Object.entries(schema?.properties ?? {}).map(([name, item]) => ({ name, schema: item, required: schema?.required?.includes(name) ?? false,
    description: item.description, place: 'JSON 请求体' }))
}

export function credential(doc: Document, operation: Operation): Credential {
  const name = Object.keys(operation.security[0] ?? {})[0]
  if (!name) return { kind: 'public', label: '公开访问', header: '', prefix: '' }
  const scheme = doc.components.securitySchemes[name]
  return name === 'apiKey'
    ? { kind: 'apiKey', label: 'API Key', header: scheme.name, prefix: '', description: scheme.description }
    : { kind: 'identity', label: '外部身份验证', header: scheme.name, prefix: scheme['x-databridge-prefix'] ?? '', description: scheme.description }
}

/** The fields of each row in data[], when the API declares them (snapshot and manual APIs). */
export function rowFields(operation: Operation) {
  const schema = operation.responses[200].content?.['application/json']?.schema
  return Object.entries(schema?.properties?.data?.items?.properties ?? {})
}

const sample = (name: string, schema: SchemaObject) => schema.example ?? (schema.type === 'integer' || schema.type === 'number' ? 1 : schema.type === 'boolean' ? true : `<${name}>`)
const placeholder = (auth: Credential) => auth.kind === 'apiKey' ? 'dbk_…' : `${auth.prefix}<身份凭证>`
const origin = (doc: Document) => doc.servers[0]?.url ?? ''

/** A curl command with the required parameters filled in with samples. */
export function curlExample(doc: Document, entry: Entry) {
  const auth = credential(doc, entry.operation)
  const header = auth.header ? ` -H '${auth.header}: ${placeholder(auth)}'` : ''
  const required = inputs(entry.operation).filter(item => item.required)
  if (entry.method === 'GET') {
    // Placeholders such as <name> stay readable rather than percent-encoded.
    const query = required.map(item => `${encodeURIComponent(item.name)}=${String(sample(item.name, item.schema))}`).join('&')
    return `curl${header} '${origin(doc)}${entry.path}${query ? '?' + query : ''}'`
  }
  const body = JSON.stringify(Object.fromEntries(required.map(item => [item.name, sample(item.name, item.schema)])))
  return `curl -X POST${header} -H 'Content-Type: application/json' '${origin(doc)}${entry.path}' --data '${body}'`
}

const FORMATS: Record<string, string> = {
  date: '格式为 YYYY-MM-DD', 'date-time': '为带时区的 ISO 8601 时间，如 2026-01-31T09:30:00+08:00', int64: '为整数',
}
const formatOf = (schema: SchemaObject) =>
  FORMATS[schema.format ?? ''] ?? (schema.type === 'integer' ? '为整数' : schema.type === 'number' ? '为数字' : schema.type === 'boolean' ? '为 true 或 false' : '为文本')

/**
 * A prompt that tells an agent how to call the API, short enough to paste into a Skill or a conversation: the request
 * with placeholders for the caller's values, what each value looks like, where the credential comes from (an
 * environment variable of the agent, so that nobody's token is written into the prompt) and what to do with the result.
 */
export function agentPrompt(doc: Document, entry: Entry, tokenEnv: string) {
  const { operation } = entry
  const mode = operation['x-databridge-mode']
  const auth = credential(doc, operation)
  const all = inputs(operation)
  const fields = all.filter(field => !field.schema['x-databridge-paging'])
  const [page, pageSize] = all.filter(field => field.schema['x-databridge-paging'])
  const optional = entry.method === 'GET' ? '可选，需要时追加到查询字符串' : '可选，不需要时省略'
  // "默认 200，最大 1000": the server's default, or the API's own maximum when that is lower.
  const limits = (schema: SchemaObject, standard: number) =>
    schema.maximum === undefined ? `默认 ${standard}` : `默认 ${Math.min(standard, schema.maximum)}，最大 ${schema.maximum}`
  const url = `${origin(doc)}${entry.path}`
  const lines: string[] = []
  if (entry.method === 'GET') {
    const required = fields.filter(field => field.required)
    lines.push('使用 GET 请求访问以下接口：', url + (required.length ? '?' + required.map(field => `${field.name}={${field.name}}`).join('&') : ''))
  } else {
    lines.push('使用 POST 请求访问以下接口，请求体为 JSON（Content-Type: application/json）：', url)
  }
  // Values described the same way share a line: "start_date / end_date 格式为 YYYY-MM-DD（必填）。"
  const groups = new Map<string, string[]>()
  for (const field of fields) {
    const text = mode === 'SQL' && field.name === 'sql' ? '为要执行的一条只读 SQL（PostgreSQL 语法）'
      : mode === 'SQL' && field.name === 'maxRows' ? `为最多返回的行数，${limits(field.schema, 200)}` : formatOf(field.schema)
    const key = `${text}（${field.required ? '必填' : optional}）`
    groups.set(key, [...groups.get(key) ?? [], field.name])
  }
  for (const [text, names] of groups) lines.push(`- ${names.join(' / ')} ${text}。`)
  if (page && pageSize) {
    lines.push(`- ${page.name} / ${pageSize.name} 为整数（${optional}）：数据较多时用于分页，${page.name} 为页码，从 1 开始；${pageSize.name} 为每页条数，${limits(pageSize.schema, 100)}。`
      + '分页返回的 meta.has_more 为 true 时还有下一页。')
  }
  if (auth.kind !== 'public') {
    lines.push(auth.prefix
      ? `- 请求头中设置 ${auth.header}，其值为「${auth.prefix}」加上环境变量 ${tokenEnv} 的值。`
      : `- 请求头中设置 ${auth.header}，其值从环境变量 ${tokenEnv} 读取。`)
  }
  if (mode === 'SQL') lines.push('执行请求后，整理并展示返回的数据（data.columns 为列，data.rows 为行）；SQL 出错时根据返回的 error 修改后重试。')
  else if (mode === 'XINGCHEN') lines.push('执行请求后，整理并展示智能体的回答。')
  else lines.push('执行请求后，整理并展示返回的数据。')
  return lines.join('\n')
}
