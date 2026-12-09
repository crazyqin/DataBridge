<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { confirm, CONNECTION_LABELS, DEFAULT_TENANT, formatTime, request, session, type ConnectionKind, type ConnectionSummary } from '../api'
import ConnectionEditor from './ConnectionEditor.vue'
import Sources from './Sources.vue'
import UiIcon from '../components/UiIcon.vue'
const props = defineProps<{ databases?: boolean }>()
const connections = ref<ConnectionSummary[]>([])
const search = ref('')
const kind = ref<ConnectionKind | 'DATABASE'>(props.databases ? 'DATABASE' : 'EXTERNAL_AUTH')
const sources = ref<InstanceType<typeof Sources>>()
// The Studio entry /open/dataskill/* is one for the platform, configured in the default tenant.
const kinds = session.tenant?.id === DEFAULT_TENANT ? ['EXTERNAL_AUTH', 'XINGCHEN', 'DATASKILL'] as const : ['EXTERNAL_AUTH', 'XINGCHEN'] as const
const count = (value: ConnectionKind) => connections.value.filter(item => item.kind === value).length
function create() {
  if (kind.value === 'DATABASE') sources.value?.edit()
  else editor.value = { kind: kind.value }
}
const loading = ref(false)
// A shared connection is the platform administrators' to change; another tenant's is only for selecting.
const editable = (row: ConnectionSummary) => row.owned && (!row.shared || !!session.account?.platformAdmin)
const inUse = (row: ConnectionSummary) => !!row.usedBy.length || !!row.usedByConnections.length || row.activeIntegration || row.usedByOtherTenants > 0
const editor = ref<{ id?: number; kind: ConnectionKind }>()
const visible = computed(() => connections.value.filter(item => item.kind === kind.value && item.name.toLowerCase().includes(search.value.toLowerCase())))
async function load() {
  loading.value = true
  try { connections.value = await request<ConnectionSummary[]>('/admin/connections') } finally { loading.value = false }
}
async function remove(connection: ConnectionSummary) {
  if (!await confirm(`删除连接「${connection.name}」？`, '删除连接')) return
  await request(`/admin/connections/${connection.id}`, { method: 'DELETE' }); await load()
}
onMounted(load)
</script>

<template>
  <div class="page-head">
    <h2>连接</h2>
    <el-button type="primary" @click="create"><UiIcon name="plus" />新建{{ kind === 'DATABASE' ? '数据库' : CONNECTION_LABELS[kind] }}</el-button>
  </div>
  <el-radio-group v-model="kind" class="connection-tabs">
    <el-radio-button v-for="value in kinds" :key="value" :value="value">{{ CONNECTION_LABELS[value] }}<span class="tab-count">{{ count(value) }}</span></el-radio-button>
    <el-radio-button value="DATABASE">数据库</el-radio-button>
  </el-radio-group>
  <Sources v-if="kind === 'DATABASE'" ref="sources" />
  <el-card v-else shadow="never" v-loading="loading">
    <div class="table-toolbar">
      <el-input v-model="search" clearable placeholder="搜索连接名称" style="max-width: 320px"><template #prefix><UiIcon name="search" /></template></el-input>
      <span class="muted toolbar-count">修改后关联接口立即生效</span>
    </div>
    <el-table :data="visible" :empty-text="`还没有${CONNECTION_LABELS[kind]}，点击右上角新建`">
      <el-table-column label="名称" min-width="220"><template #default="{ row }"><strong>{{ row.name }}</strong>
        <el-tag v-if="!row.owned" class="share-tag" type="warning">其他租户共享</el-tag><el-tag v-else-if="row.shared" class="share-tag" type="success">已共享给所有租户</el-tag></template></el-table-column>
      <el-table-column label="使用范围" min-width="240"><template #default="{ row }">
        <div v-if="row.usedBy.length" class="tag-list"><el-tag v-for="api in row.usedBy.slice(0, 3)" :key="api.id" type="info">{{ api.name }}</el-tag><span v-if="row.usedBy.length > 3" class="muted">等 {{ row.usedBy.length }} 个接口</span></div>
        <div v-if="row.usedByConnections.length" class="tag-list"><el-tag v-for="connection in row.usedByConnections" :key="connection.id" type="info">Studio：{{ connection.name }}</el-tag></div>
        <template v-if="row.kind === 'DATASKILL'"><el-tag :type="row.activeIntegration ? 'success' : 'info'">{{ row.activeIntegration ? '反馈入口已启用' : '反馈入口未启用' }}</el-tag><div class="muted">/open/dataskill/*</div></template>
        <div v-if="row.usedByOtherTenants" class="muted">另有 {{ row.usedByOtherTenants }} 处在其他租户使用</div>
        <span v-else-if="!row.usedBy.length && !row.usedByConnections.length" class="muted">尚未被使用</span>
      </template></el-table-column>
      <el-table-column label="更新时间" min-width="175"><template #default="{ row }">{{ formatTime(row.updatedAt) }}</template></el-table-column>
      <el-table-column label="操作" width="130"><template #default="{ row }">
        <template v-if="editable(row)">
          <el-button link type="primary" @click="editor = { id: row.id, kind: row.kind }">编辑</el-button>
          <el-tooltip :disabled="!inUse(row)" content="正在使用的连接不能删除：请先解除接口引用（包括其他租户），或停用 Studio 反馈入口"><span><el-button link type="danger" :disabled="inUse(row)" @click="remove(row)">删除</el-button></span></el-tooltip>
        </template>
        <span v-else class="muted">{{ row.owned ? '仅平台管理员可修改' : '只能选用' }}</span>
      </template></el-table-column>
    </el-table>
  </el-card>
  <ConnectionEditor v-if="editor" :key="`${editor.kind}-${editor.id}`" :id="editor.id" :kind="editor.kind" @close="editor = undefined" @saved="editor = undefined; load()" />
</template>

<style scoped>
.connection-tabs { margin-bottom: 16px; flex-wrap: wrap; }
.share-tag { margin-left: 8px; }
.tab-count { margin-left: 6px; color: var(--muted); font-variant-numeric: tabular-nums; }
.connection-tabs :deep(.is-active) .tab-count { color: inherit; opacity: .8; }
</style>
