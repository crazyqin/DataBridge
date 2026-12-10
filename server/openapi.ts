import type { Api } from './apis.ts'
import type { FieldType } from './values.ts'

/** OpenAPI 3.0 description of a tenant's enabled open APIs, for its callers. Settings such as SQL never appear. */

type Schema = Record<string, unknown>

const TYPES: Record<FieldType, Schema> = {
  string: { type: 'string' },
  integer: { type: 'integer', format: 'int64', description: '64 位整数，超出 JavaScript 安全范围时按原精度输出' },
  decimal: { type: 'number', description: '按数据库中的原始精度输出，如 1.50' },
  boolean: { type: 'boolean' },
  date: { type: 'string', format: 'date', example: '2026-01-31' },
  datetime: { type: 'string', format: 'date-time', example: '2026-01-31T09:30:00+08:00', description: '不带时区偏移时按服务器时区解释' },
}
const MODES: Record<Api['mode'], string> = {
  REALTIME: '实时查询：每次调用执行查询，返回当时的数据。',
  SNAPSHOT: '定时同步：返回最近一次同步的数据，meta.last_sync_time 为同步时间。',
  MANUAL: '手工维护：返回平台中维护的数据。',
  XINGCHEN: '星辰智能体转发：验证身份后转发到星辰平台，直接返回平台的 JSON 或 SSE，不使用 data/meta 包装，也不支持分页。',
}

const error = { type: 'object', required: ['code', 'message', 'request_id'], properties: {
  code: { type: 'integer', description: 'HTTP 状态码 × 100 + 序号，如 40001' },
  message: { type: 'string' },
  request_id: { type: 'string', description: '与响应头 X-Request-ID 相同，排查问题时提供' },
} }
const errors = {
  400: '参数不合法或未声明',
  401: '缺少或无效的 API Key / 身份凭证',
  403: '无权调用此接口（API Key 未授权、User-Agent 不允许或人员授权未通过）',
  404: '接口不存在或未启用',
  422: '未分页时结果超过最大行数',
  503: '服务繁忙或配置无效，请稍后重试',
}

/** Which names carry the page number and size: page/pageSize unless the API uses those names itself. */
function pageKeys(api: Pick<Api, 'mode' | 'params' | 'filters'>) {
  const taken = api.mode === 'REALTIME' ? api.params.map(param => param.name) : api.filters
  return { page: taken.includes('page') ? '_page' : 'page', pageSize: taken.includes('pageSize') ? '_pageSize' : 'pageSize' }
}

/** version identifies the configuration: the time the most recently changed API was saved. */
export function openApi(apis: Api[], info: { tenant: string; origin: string }) {
  const enabled = apis.filter(item => item.enabled).sort((a, b) => a.path.localeCompare(b.path))
  const securitySchemes: Record<string, Schema> = { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key',
    description: '在「调用密钥」中创建并授权到接口的 Key' } }
  const paths: Record<string, Record<string, unknown>> = {}
  for (const api of enabled) {
    const inputs = api.mode === 'REALTIME' || api.mode === 'XINGCHEN'
      ? api.params.map(param => ({ name: param.name, required: param.required, schema: TYPES[param.type], description: '' }))
      : api.filters.map(name => ({ name, required: false, schema: TYPES[api.fields.find(field => field.name === name)!.type],
        description: '按此字段等值过滤，按字段类型比较（如 1.50 与 1.5 相等）' }))
    if (api.mode !== 'XINGCHEN') {
      const keys = pageKeys(api)
      inputs.push({ name: keys.page, required: false, schema: { type: 'integer', minimum: 1 }, description: '页码，传入页码或每页条数时开启分页' },
        { name: keys.pageSize, required: false, schema: { type: 'integer', minimum: 1, maximum: Math.min(100_000, api.maxRows) },
          description: `每页条数，默认 ${Math.min(100, api.maxRows)}` })
    }
    let security: Record<string, string[]>[] = []
    if (api.auth === 'API_KEY') security = [{ apiKey: [] }]
    if (api.auth === 'EXTERNAL' && api.externalAuth) {
      const scheme = `identity_${api.authConnectionId}`
      securitySchemes[scheme] = { type: 'apiKey', in: 'header', name: api.externalAuth.inputHeader,
        description: `${api.authConnectionName ?? '身份服务'}的身份凭证${api.externalAuth.inputPrefix ? `，带前缀「${api.externalAuth.inputPrefix}」` : ''}` }
      security = [{ [scheme]: [] }]
    }
    const row = api.mode === 'MANUAL' || api.mode === 'SNAPSHOT'
      ? { type: 'object', properties: Object.fromEntries(api.fields.map(field => [field.name, { ...TYPES[field.type], nullable: true }])),
        description: '有备注时另含 __databridge_remark' }
      : { type: 'object', additionalProperties: true, description: '列名和取值与查询结果一致' }
    const success = api.mode === 'XINGCHEN'
      ? { description: '星辰平台的原始响应', content: { 'application/json': { schema: { type: 'object' } }, 'text/event-stream': { schema: { type: 'string' } } } }
      : { description: '成功', content: { 'application/json': { schema: { type: 'object', required: ['code', 'message', 'data', 'meta'], properties: {
        code: { type: 'integer', enum: [0] }, message: { type: 'string', example: 'success' }, data: { type: 'array', items: row },
        meta: { type: 'object', properties: {
          count: { type: 'integer', description: '本次返回的条数' }, source: { type: 'string', example: api.mode }, request_id: { type: 'string' },
          ...(api.mode === 'SNAPSHOT' ? { last_sync_time: { type: 'string', format: 'date-time', nullable: true } } : {}),
          page: { type: 'integer' }, page_size: { type: 'integer' }, total: { type: 'integer' }, total_pages: { type: 'integer' },
          has_more: { type: 'boolean', description: '分页时才有 page 至 has_more' } } } } } } } }
    const operation: Record<string, unknown> = {
      operationId: api.code, summary: api.name,
      description: [MODES[api.mode], api.userAgents.length ? `只接受以下 User-Agent：${api.userAgents.join('、')}` : ''].filter(Boolean).join('\n\n'),
      security,
      responses: { 200: success, ...Object.fromEntries(Object.entries(errors).map(([status, description]) => [status,
        { description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }])) },
    }
    if (api.method === 'GET') {
      operation.parameters = inputs.map(input => ({ in: 'query', name: input.name, required: input.required, schema: input.schema,
        ...(input.description ? { description: input.description } : {}) }))
    } else {
      operation.requestBody = { required: inputs.some(input => input.required), content: { 'application/json': { schema: { type: 'object',
        additionalProperties: false, required: inputs.filter(input => input.required).map(input => input.name),
        properties: Object.fromEntries(inputs.map(input => [input.name, { ...input.schema, ...(input.description ? { description: input.description } : {}) }])) } } } }
    }
    paths[api.path] = { ...paths[api.path], [api.method.toLowerCase()]: operation }
  }
  return {
    openapi: '3.0.3',
    info: { title: `${info.tenant} 接口文档`, version: enabled.map(api => api.updatedAt).sort().at(-1) ?? '—',
      description: '由 DataBridge 根据已启用接口的配置生成。GET 接口的参数放在查询字符串，POST 接口的参数放在 JSON 请求体；未声明的参数会被拒绝。' },
    servers: [{ url: info.origin }],
    paths,
    components: { schemas: { Error: error }, securitySchemes },
  }
}
