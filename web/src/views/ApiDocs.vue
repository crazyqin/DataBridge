<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import { request, session } from '../api'
import { copyText } from '../clipboard.ts'
import UiIcon from '../components/UiIcon.vue'

/** Renders the OpenAPI document the server generates from the tenant's enabled APIs. */
interface SchemaObject { type?: string; format?: string; description?: string; example?: unknown; properties?: Record<string, SchemaObject>; required?: string[]; items?: SchemaObject }
interface Operation {
  operationId: string; summary: string; description: string; security: Record<string, string[]>[]
  parameters?: { name: string; required: boolean; schema: SchemaObject; description?: string }[]
  requestBody?: { content: { 'application/json': { schema: SchemaObject } } }
  responses: Record<string, { description: string; content?: Record<string, { schema: SchemaObject }> }>
}
interface Document {
  info: { title: string; version: string; description: string }; servers: { url: string }[]
  paths: Record<string, Record<string, Operation>>
  components: { securitySchemes: Record<string, { name: string; description: string }> }
}
interface Entry { path: string; method: string; operation: Operation }

const doc = ref<Document>()
const loading = ref(false)
const search = ref('')
const origin = computed(() => doc.value?.servers[0]?.url ?? window.location.origin)
const entries = computed<Entry[]>(() => Object.entries(doc.value?.paths ?? {}).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({ path, method: method.toUpperCase(), operation }))))
const visible = computed(() => {
  const query = search.value.trim().toLowerCase()
  return entries.value.filter(entry => !query || entry.path.toLowerCase().includes(query) || entry.operation.summary.toLowerCase().includes(query))
})

async function load() {
  loading.value = true
  try { doc.value = await request<Document>('/admin/api-docs') } finally { loading.value = false }
}
function downloadJson() {
  const blob = new Blob([JSON.stringify(doc.value, null, 2)], { type: 'application/json' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `${session.tenant?.code ?? 'databridge'}-openapi.json`
  link.click()
  URL.revokeObjectURL(link.href)
}

const typeOf = (schema: SchemaObject) => [schema.type, schema.format].filter(Boolean).join(' · ')
function inputs(operation: Operation) {
  if (operation.parameters) return operation.parameters.map(item => ({ ...item, place: '查询参数' }))
  const schema = operation.requestBody?.content['application/json'].schema
  return Object.entries(schema?.properties ?? {}).map(([name, item]) => ({ name, schema: item, required: schema?.required?.includes(name) ?? false,
    description: item.description, place: 'JSON 请求体' }))
}
function credential(operation: Operation) {
  const name = Object.keys(operation.security[0] ?? {})[0]
  if (!name) return { label: '公开访问', header: '' }
  const scheme = doc.value!.components.securitySchemes[name]
  return { label: name === 'apiKey' ? 'API Key' : '外部身份验证', header: scheme.name, description: scheme.description }
}
function rowFields(operation: Operation) {
  const schema = operation.responses[200].content?.['application/json']?.schema
  return Object.entries(schema?.properties?.data?.items?.properties ?? {})
}
function example(entry: Entry) {
  const auth = credential(entry.operation)
  const header = auth.header ? ` -H '${auth.header}: ${auth.label === 'API Key' ? 'dbk_…' : '<身份凭证>'}'` : ''
  const sample = (schema: SchemaObject) => schema.example ?? (schema.type === 'integer' || schema.type === 'number' ? 1 : schema.type === 'boolean' ? true : '…')
  const required = inputs(entry.operation).filter(item => item.required)
  if (entry.method === 'GET') {
    const query = new URLSearchParams(required.map(item => [item.name, String(sample(item.schema))])).toString()
    return `curl${header} '${origin.value}${entry.path}${query ? '?' + query : ''}'`
  }
  const body = JSON.stringify(Object.fromEntries(required.map(item => [item.name, sample(item.schema)])))
  return `curl -X POST${header} -H 'Content-Type: application/json' '${origin.value}${entry.path}' --data '${body}'`
}
async function copy(text: string) {
  if (await copyText(text)) ElMessage.success('已复制')
  else ElMessage.warning('浏览器不允许复制，请手动选择文本复制')
}
onMounted(load)
</script>

<template>
  <div class="page-head">
    <div><h2>接口文档</h2><p>根据「{{ session.tenant?.name }}」已启用的接口自动生成，只有登录后可以查看；可下载 OpenAPI 文件发给调用方</p></div>
    <div class="page-actions">
      <el-button :loading="loading" @click="load"><UiIcon v-if="!loading" name="refresh" />刷新</el-button>
      <el-button type="primary" :disabled="!doc" @click="downloadJson"><UiIcon name="exports" />下载 OpenAPI（JSON）</el-button>
    </div>
  </div>
  <el-card v-loading="loading" shadow="never">
    <div class="table-toolbar">
      <el-input v-model="search" clearable placeholder="搜索接口名称或路径" style="max-width: 320px"><template #prefix><UiIcon name="search" /></template></el-input>
      <span class="muted toolbar-count">{{ visible.length }} 个接口 · 服务地址 {{ origin }} · 配置版本 {{ doc?.info.version }}</span>
    </div>
    <p class="muted">GET 接口的参数放在查询字符串，POST 接口放在 JSON 请求体；未声明的参数会被拒绝。出错时返回 <code>{"code","message","request_id"}</code>，<code>request_id</code> 与响应头 X-Request-ID 相同。</p>
    <el-empty v-if="doc && !visible.length" description="暂无已启用的接口" />
    <el-collapse>
      <el-collapse-item v-for="entry in visible" :key="entry.method + entry.path" :name="entry.method + entry.path">
        <template #title><span class="method-badge">{{ entry.method }}</span><code class="doc-path">{{ entry.path }}</code><span class="doc-summary">{{ entry.operation.summary }}</span><el-tag size="small" type="info">{{ credential(entry.operation).label }}</el-tag></template>
        <p v-for="line in entry.operation.description.split('\n\n')" :key="line" class="doc-text">{{ line }}</p>
        <h4>调用方式</h4>
        <p class="doc-text">
          <template v-if="credential(entry.operation).header">在请求头 <code>{{ credential(entry.operation).header }}</code> 中携带凭证：{{ credential(entry.operation).description }}</template>
          <template v-else>无需凭证。</template>
        </p>
        <div class="doc-example"><code>{{ example(entry) }}</code><el-button link type="primary" @click="copy(example(entry))">复制</el-button></div>
        <h4>请求参数</h4>
        <el-table :data="inputs(entry.operation)" empty-text="无参数" size="small">
          <el-table-column prop="name" label="参数" min-width="140" />
          <el-table-column prop="place" label="位置" width="110" />
          <el-table-column label="类型" min-width="130"><template #default="{ row }">{{ typeOf(row.schema) }}</template></el-table-column>
          <el-table-column label="必填" width="70"><template #default="{ row }">{{ row.required ? '是' : '否' }}</template></el-table-column>
          <el-table-column label="说明" min-width="260"><template #default="{ row }">{{ row.description || row.schema.description || '' }}</template></el-table-column>
        </el-table>
        <template v-if="rowFields(entry.operation).length">
          <h4>返回数据 data[] 的字段</h4>
          <el-table :data="rowFields(entry.operation)" size="small">
            <el-table-column label="字段" min-width="140"><template #default="{ row }">{{ row[0] }}</template></el-table-column>
            <el-table-column label="类型" min-width="130"><template #default="{ row }">{{ typeOf(row[1]) }}</template></el-table-column>
            <el-table-column label="说明" min-width="260"><template #default="{ row }">{{ row[1].description || '' }}</template></el-table-column>
          </el-table>
        </template>
        <h4>错误</h4>
        <div class="tag-list"><el-tag v-for="(response, status) in entry.operation.responses" v-show="status !== '200'" :key="status" type="info">{{ status }} {{ response.description }}</el-tag></div>
      </el-collapse-item>
    </el-collapse>
  </el-card>
</template>

<style scoped>
.doc-path { margin: 0 10px; }
.doc-summary { margin-right: 10px; color: var(--secondary); }
.doc-text { margin: 6px 0; color: var(--secondary); line-height: 1.7; }
.doc-example { display: flex; align-items: flex-start; gap: 8px; background: var(--soft); border-radius: 8px; padding: 10px 12px; overflow-wrap: anywhere; }
.doc-example code { flex: 1; }
h4 { margin: 16px 0 8px; font-size: 13px; }
</style>
