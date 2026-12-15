<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import { formatTime, request } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface DatabaseRow {
  key: string; limit: number | null; running: number; waiting: number
  sources: { tenantCode: string; tenantName: string; name: string; sqlApis: number }[]
}
interface Settings {
  databaseLimit: number; tenantLimit: number; userLimit: number; queueSeconds: number; queueMax: number
  maxResultMb: number; maxRowMb: number; version: number; updatedAt: string | null; databases: DatabaseRow[]
}

const settings = ref<Settings>()
const loading = ref(false)
const saving = ref(false)
const sqlApis = (database: DatabaseRow) => database.sources.reduce((sum, source) => sum + source.sqlApis, 0)
const used = computed(() => settings.value?.databases.filter(database => sqlApis(database) || database.limit !== null) ?? [])
const unused = computed(() => settings.value?.databases.filter(database => !sqlApis(database) && database.limit === null) ?? [])
const showUnused = ref(false)

async function load() {
  loading.value = true
  try { settings.value = await request<Settings>('/admin/sql-settings') } finally { loading.value = false }
}

async function save() {
  if (!settings.value || saving.value) return
  saving.value = true
  try {
    const { databases, updatedAt: _updatedAt, ...values } = settings.value
    settings.value = await request<Settings>('/admin/sql-settings', { method: 'PUT',
      body: { ...values, databases: databases.map(database => ({ key: database.key, limit: database.limit })) } })
    ElMessage.success('已保存，下一次调用起生效')
  } finally { saving.value = false }
}

onMounted(load)
</script>

<template>
  <div class="page-head">
    <div><h2>自助 SQL 设置</h2><p class="muted">所有租户的自助 SQL 接口共用的并发限制。一次调用要同时满足数据库、租户和个人三层上限才会执行，否则排队等待。</p></div>
    <div class="page-actions"><el-button :loading="loading" @click="load"><UiIcon name="refresh" />刷新</el-button></div>
  </div>
  <el-card v-if="settings" v-loading="loading" shadow="never">
    <el-form label-position="top" @submit.prevent="save">
      <div class="form-grid">
        <el-form-item label="每个数据库（默认）"><el-input-number v-model="settings.databaseLimit" :min="1" :max="1000" />
          <div class="field-help">按「主机:端口/库名」合并所有租户的调用，保护数据库本身；下方可为单个数据库另设。</div></el-form-item>
        <el-form-item label="每个租户（默认）"><el-input-number v-model="settings.tenantLimit" :min="1" :max="1000" />
          <div class="field-help">一个租户的全部自助 SQL 接口合计；可在「租户」页为单个租户另设。</div></el-form-item>
        <el-form-item label="每人"><el-input-number v-model="settings.userLimit" :min="1" :max="1000" />
          <div class="field-help">同一工号在同一租户内同时执行的查询。</div></el-form-item>
        <el-form-item label="排队等待（秒）"><el-input-number v-model="settings.queueSeconds" :min="0" :max="120" />
          <div class="field-help">超过等待时间仍未轮到时返回 503，并带 Retry-After；0 表示不排队。</div></el-form-item>
        <el-form-item label="排队人数上限"><el-input-number v-model="settings.queueMax" :min="0" :max="10000" />
          <div class="field-help">全平台同时排队的调用数，超过时需要排队的调用直接返回 503；有空闲名额的调用不受影响。</div></el-form-item>
        <el-form-item label="单次结果上限（MB）"><el-input-number v-model="settings.maxResultMb" :min="1" :max="100" />
          <div class="field-help">按返回的 JSON 计算。超过时只返回此前的行，并标记 truncated_by = bytes。结果在发送前保存在内存中，并发数 × 此值即最坏情况下的内存占用。</div></el-form-item>
        <el-form-item label="单行上限（MB）"><el-input-number v-model="settings.maxRowMb" :min="1" :max="settings.maxResultMb" />
          <div class="field-help">某一行超过时调用失败（422），提示只查询需要的列或截取长字段。</div></el-form-item>
      </div>

      <div class="section-heading"><h3>数据库</h3><span class="muted">当前执行与排队数为打开或刷新页面时的情况</span></div>
      <el-table :data="showUnused ? [...used, ...unused] : used" empty-text="还没有自助 SQL 接口">
        <el-table-column label="数据库" min-width="220"><template #default="{ row }"><code>{{ row.key }}</code></template></el-table-column>
        <el-table-column label="数据源" min-width="240">
          <template #default="{ row }">
            <div v-for="source in (row as DatabaseRow).sources" :key="`${source.tenantCode}/${source.name}`">{{ source.tenantName }} · {{ source.name }}<span v-if="source.sqlApis" class="muted">（{{ source.sqlApis }} 个自助 SQL 接口）</span></div>
            <span v-if="!row.sources.length" class="muted">已没有数据源使用</span>
          </template>
        </el-table-column>
        <el-table-column label="执行 / 排队" width="110"><template #default="{ row }">{{ row.running }} / {{ row.waiting }}</template></el-table-column>
        <el-table-column label="单独设置并发上限" width="230">
          <template #default="{ row }">
            <el-switch :model-value="row.limit !== null" aria-label="单独设置并发上限" @update:model-value="row.limit = $event ? settings!.databaseLimit : null" />
            <el-input-number v-if="row.limit !== null" v-model="row.limit" :min="1" :max="1000" size="small" style="margin-left: 8px; width: 100px" />
            <span v-else class="muted" style="margin-left: 8px">使用默认 {{ settings.databaseLimit }}</span>
          </template>
        </el-table-column>
      </el-table>
      <el-button v-if="unused.length" link type="primary" style="margin-top: 8px" @click="showUnused = !showUnused">{{ showUnused ? '隐藏' : '显示' }}未用于自助 SQL 的数据库（{{ unused.length }}）</el-button>
      <p class="muted">同一个数据库分别用 IP 和主机名配置时，会被当作两个数据库分开计数。</p>

      <div class="editor-footer">
        <span class="muted">{{ settings.updatedAt ? `上次修改 ${formatTime(settings.updatedAt)}` : '使用默认设置' }}</span>
        <el-button type="primary" native-type="submit" :loading="saving">保存</el-button>
      </div>
    </el-form>
  </el-card>
</template>
