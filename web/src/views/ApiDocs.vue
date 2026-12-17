<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import { request, session } from '../api'
import { credential, curlExample, entriesOf, inputs, rowFields, typeOf, type Document, type Entry } from '../api-doc.ts'
import { copyText } from '../clipboard.ts'
import UiIcon from '../components/UiIcon.vue'
import AgentGuide from './AgentGuide.vue'

/** Renders the OpenAPI document the server generates from the tenant's enabled APIs. */
const doc = ref<Document>()
const loading = ref(false)
const search = ref('')
const guide = ref<Entry>()
const origin = computed(() => doc.value?.servers[0]?.url ?? window.location.origin)
const entries = computed<Entry[]>(() => doc.value ? entriesOf(doc.value) : [])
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
        <template #title><span class="method-badge">{{ entry.method }}</span><code class="doc-path">{{ entry.path }}</code><span class="doc-summary">{{ entry.operation.summary }}</span><el-tag size="small" type="info">{{ credential(doc!, entry.operation).label }}</el-tag></template>
        <p v-for="line in entry.operation.description.split('\n\n')" :key="line" class="doc-text">{{ line }}</p>
        <h4>调用方式</h4>
        <p class="doc-text">
          <template v-if="credential(doc!, entry.operation).header">在请求头 <code>{{ credential(doc!, entry.operation).header }}</code> 中携带凭证：{{ credential(doc!, entry.operation).description }}</template>
          <template v-else>无需凭证。</template>
          <el-button link type="primary" class="agent-link" @click="guide = entry">在 Agent 中调用</el-button>
        </p>
        <div class="doc-example"><code>{{ curlExample(doc!, entry) }}</code><el-button link type="primary" @click="copy(curlExample(doc!, entry))">复制</el-button></div>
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
  <AgentGuide v-if="guide" :path="guide.path" :method="guide.method" :doc="doc" @close="guide = undefined" />
</template>

<style scoped>
.doc-path { margin: 0 10px; }
.doc-summary { margin-right: 10px; color: var(--secondary); }
.doc-text { margin: 6px 0; color: var(--secondary); line-height: 1.7; }
.doc-example { display: flex; align-items: flex-start; gap: 8px; background: var(--soft); border-radius: 8px; padding: 10px 12px; overflow-wrap: anywhere; }
.doc-example code { flex: 1; }
.agent-link { margin-left: 8px; vertical-align: baseline; }
h4 { margin: 16px 0 8px; font-size: 13px; }
</style>
