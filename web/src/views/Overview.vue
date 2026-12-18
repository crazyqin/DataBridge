<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { formatTime, request, type Api, type ConnectionSummary, type Datasource, type LogStats, type LogWindow } from '../api'
import UiIcon from '../components/UiIcon.vue'
import TourSpotlight from '../components/TourSpotlight.vue'
import { pauseTour, tour } from '../tour'
const emit = defineEmits<{ navigate: [page: 'apis' | 'connections' | 'sources' | 'logs']; create: []; failures: [window: LogWindow] }>()
const apis = ref<Api[]>([])
const connections = ref<ConnectionSummary[]>([])
const sources = ref<Datasource[]>([])
const logs = ref<{ id: number; at: string; ok: boolean; apiId: number | null; apiName: string | null; elapsedMs: number; error: string | null }[]>([])
const stats = ref<LogStats>()
const failureRate = computed(() => stats.value?.total ? `${(stats.value.failed / stats.value.total * 100).toFixed(1)}%` : '—')
const loading = ref(true)
const active = computed(() => apis.value.filter(api => api.enabled).length)
const apiName = (id: number | null) => apis.value.find(api => api.id === id)?.name ?? (id === null ? '未匹配接口' : `已删除接口 #${id}`)
async function load() {
  loading.value = true
  try {
    await Promise.allSettled([
      request<Api[]>('/admin/apis').then(value => { apis.value = value }),
      request<ConnectionSummary[]>('/admin/connections').then(value => { connections.value = value }),
      request<Datasource[]>('/admin/datasources').then(value => { sources.value = value }),
      request<{ items: typeof logs.value }>('/admin/logs?limit=8&origin=CALL').then(value => { logs.value = value.items }),
      request<LogStats>('/admin/logs/stats').then(value => { stats.value = value }).catch(() => { stats.value = undefined }),
    ])
  } finally { loading.value = false }
}
onMounted(load)
</script>
<template>
  <div v-loading="loading">
    <div class="page-head"><h2>工作台</h2><div class="page-actions"><el-button :loading="loading" @click="load"><UiIcon v-if="!loading" name="refresh" />刷新</el-button><el-button type="primary" data-tour="create-api" @click="emit('create')"><UiIcon name="plus" />创建接口</el-button></div></div>
    <div class="metric-grid">
      <button class="metric-card" @click="emit('navigate', 'apis')"><span class="metric-label">已启用接口<span class="metric-icon"><UiIcon name="apis" /></span></span><strong>{{ active }}<small>/ {{ apis.length }}</small></strong><em>查看全部接口<UiIcon name="arrow" /></em></button>
      <button class="metric-card tone-violet" @click="emit('navigate', 'connections')"><span class="metric-label">共享连接<span class="metric-icon"><UiIcon name="connections" /></span></span><strong>{{ connections.length }}</strong><em>身份服务、星辰与 Studio<UiIcon name="arrow" /></em></button>
      <button class="metric-card tone-sand" @click="emit('navigate', 'sources')"><span class="metric-label">数据库连接<span class="metric-icon"><UiIcon name="sources" /></span></span><strong>{{ sources.length }}</strong><em>管理数据源<UiIcon name="arrow" /></em></button>
      <button class="metric-card" :class="{ 'tone-rose': stats && stats.failed > 0 }" :disabled="!stats" :title="stats ? `${formatTime(stats.from)} 至 ${formatTime(stats.to)}` : undefined" @click="stats && emit('failures', { from: stats.from, to: stats.to })">
        <span class="metric-label">近 24 小时失败调用<span class="metric-icon"><UiIcon name="activity" /></span></span><strong :class="{ danger: stats && stats.failed > 0 }">{{ stats?.failed ?? '—' }}</strong>
        <span v-if="stats" class="call-summary">共 {{ stats.total }} 次调用 · {{ stats.total ? `失败率 ${failureRate}` : '暂无调用' }}</span>
        <em>{{ stats ? '查看失败日志' : '统计暂不可用，请刷新' }}<UiIcon v-if="stats" name="arrow" /></em>
      </button>
    </div>
    <el-card shadow="never"><div class="section-heading"><h3>最近调用</h3><el-button text @click="emit('navigate', 'logs')">全部日志<UiIcon name="arrow" class="trailing-icon" /></el-button></div>
      <el-table :data="logs" empty-text="接口开始接收请求后，最近调用会显示在这里">
        <el-table-column label="接口" min-width="160"><template #default="{ row }">{{ row.apiName || apiName(row.apiId) }}</template></el-table-column>
        <el-table-column label="时间" min-width="175"><template #default="{ row }">{{ formatTime(row.at) }}</template></el-table-column>
        <el-table-column label="结果" width="100"><template #default="{ row }"><el-tag :type="row.ok ? 'success' : 'danger'">{{ row.ok ? '成功' : '失败' }}</el-tag></template></el-table-column>
        <el-table-column label="耗时" width="110"><template #default="{ row }">{{ row.elapsedMs }} ms</template></el-table-column>
        <el-table-column prop="error" label="说明" min-width="200" show-overflow-tooltip />
      </el-table>
    </el-card>
    <!-- The first step of the Hello tour; App turns this click into the tour's API form. -->
    <TourSpotlight v-if="tour.running && tour.step === 1" :targets="['create-api']" title="创建第一个接口" :index="1" :total="8"
      text="点击「创建接口」，进入实时查询表单。我们用 Hello 做一次练习。" primary="创建接口" @primary="emit('create')" @later="pauseTour" @close="pauseTour" />
  </div>
</template>
