<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { formatTime, MODE_LABELS, request, session, type Api, type ConnectionSummary, type Datasource, type LogStats, type LogWindow } from '../api'
import UiIcon from '../components/UiIcon.vue'
const emit = defineEmits<{ navigate: [page: 'apis' | 'connections' | 'sources' | 'logs' | 'directory']; create: [options?: { tutorial: true }]
  failures: [window: LogWindow] }>()
const apis = ref<Api[]>([])
const connections = ref<ConnectionSummary[]>([])
const sources = ref<Datasource[]>([])
const logs = ref<{ id: number; at: string; ok: boolean; apiId: number | null; apiName: string | null; elapsedMs: number; error: string | null }[]>([])
const stats = ref<LogStats>()
const failureRate = computed(() => stats.value?.total ? `${(stats.value.failed / stats.value.total * 100).toFixed(1)}%` : '—')
const loading = ref(true)
const directory = ref<{ count: number; usingShared: boolean; sharedDirectory: { count: number } | null }>()
const isAdmin = computed(() => session.tenant?.role === 'ADMIN')
const active = computed(() => apis.value.filter(api => api.enabled).length)
const apiName = (id: number | null) => apis.value.find(api => api.id === id)?.name ?? (id === null ? '未匹配接口' : `已删除接口 #${id}`)
async function load() {
  loading.value = true
  try {
    await Promise.allSettled([
      request<Api[]>('/admin/apis').then(value => { apis.value = value }),
      request<ConnectionSummary[]>('/admin/connections').then(value => { connections.value = value }),
      request<Datasource[]>('/admin/datasources').then(value => { sources.value = value }),
      request<typeof directory.value>('/admin/directory').then(value => { directory.value = value }),
      request<{ items: typeof logs.value }>('/admin/logs?limit=8').then(value => { logs.value = value.items }),
      request<LogStats>('/admin/logs/stats').then(value => { stats.value = value }).catch(() => { stats.value = undefined }),
    ])
  } finally { loading.value = false }
}
onMounted(load)

// The first-API guide, shown while the tenant has no API: what the menus and the API modes are for, then a tutorial
// that builds a first API step by step. Tenants are handed over with their connections in place; it shows what is ready.
const sections = computed(() => [
  { name: '工作台', text: '接口数量、连接和最近调用一览' },
  { name: '接口管理', text: '创建、测试、启用和停用接口' },
  { name: '接口文档', text: '已启用接口的调用说明和给 Agent 的提示词' },
  { name: '数据维护', text: '查看定时同步的快照，录入手工维护的数据' },
  { name: '调用日志', text: '每次调用的结果、耗时和失败原因' },
  ...isAdmin.value ? [
    { name: '连接', text: '身份服务、星辰平台和数据库，交付时已配置好' },
    { name: '人员目录', text: '人员和部门，「谁可以调用」按它授权' },
    { name: '调用密钥', text: '给其他系统调用用的 API Key' },
    { name: '成员', text: '谁可以登录管理本租户' },
  ] : [],
])
const modes = [
  { mode: 'REALTIME', text: '每次调用执行一条 SELECT，返回数据库中的最新数据。最常用。' },
  { mode: 'SNAPSHOT', text: '按计划把查询结果存为快照，调用时读快照。适合慢查询或不需要实时的数据。' },
  { mode: 'MANUAL', text: '在「数据维护」中直接录入数据，不需要数据库。' },
  { mode: 'XINGCHEN', text: '把问题转给星辰平台上的智能体，返回它的回答。' },
  { mode: 'SQL', text: '数据支撑人员的 Agent 自己写只读 SQL 查询，由租户管理员配置。' },
] as const
const named = (items: { name: string }[], unit: string) => items.length === 1 ? items[0].name : `${items.length} ${unit}`
const readiness = computed(() => {
  const identity = connections.value.filter(item => item.kind === 'EXTERNAL_AUTH')
  const staff = directory.value?.usingShared ? directory.value.sharedDirectory?.count ?? 0 : directory.value?.count ?? 0
  return [
    { label: '身份服务', ok: identity.length > 0, value: identity.length ? named(identity, '个') : '未配置', page: 'connections' as const },
    { label: '数据库', ok: sources.value.length > 0, value: sources.value.length ? named(sources.value, '个') : '未配置', page: 'sources' as const },
    { label: '人员目录', ok: staff > 0, value: staff ? `${staff} 人` : '未同步', page: 'directory' as const },
  ]
})
</script>
<template>
  <div v-loading="loading">
    <div class="page-head"><h2>工作台</h2><div class="page-actions"><el-button :loading="loading" @click="load"><UiIcon v-if="!loading" name="refresh" />刷新</el-button><el-button type="primary" @click="emit('create')"><UiIcon name="plus" />创建接口</el-button></div></div>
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
    <section v-if="!loading && !apis.length" class="editor-section onboarding">
      <div class="section-heading"><h3>欢迎使用数桥</h3><span>先花一分钟认识一下，再跟着做出第一个接口</span></div>
      <ol class="onboarding-steps">
        <li>
          <strong>认识数桥</strong>
          <p>数桥把数据库查询、智能体等能力包装成 HTTP 接口，供 Agent 的 Skill 调用；调用者是谁、能看什么，由身份服务和人员授权决定。</p>
          <div class="intro-grid">
            <div><h4>左侧菜单</h4><dl><template v-for="item in sections" :key="item.name"><dt>{{ item.name }}</dt><dd>{{ item.text }}</dd></template></dl></div>
            <div><h4>五种接口模式</h4><dl><template v-for="item in modes" :key="item.mode"><dt>{{ MODE_LABELS[item.mode] }}</dt><dd>{{ item.text }}</dd></template></dl></div>
          </div>
        </li>
        <li>
          <strong>跟着做：第一个接口「Hello」</strong>
          <p>做一个最简单的实时查询接口：只有你自己能调用，返回「hello 你的工号」和你传入的日期，不读取任何业务表。一路会用到外部身份验证、人员授权、数据源、SQL 参数、测试和启用，页面顶部的引导会一步步提示，每一步都可以让它帮你填好。</p>
          <div class="ready-list">
            <component :is="isAdmin ? 'button' : 'span'" v-for="item in readiness" :key="item.label" class="ready-item" :class="{ missing: !item.ok }" @click="isAdmin && emit('navigate', item.page)">
              <UiIcon v-if="item.ok" name="check" /><span v-else class="ready-mark">!</span>{{ item.label }}<em>{{ item.value }}</em>
            </component>
          </div>
          <p v-if="readiness.some(item => !item.ok)" class="ready-note">{{ isAdmin ? '还缺少上面标出的连接，可点击前往配置。' : '还缺少上面标出的连接，请联系租户管理员配置。' }}</p>
          <el-button type="primary" class="tutorial-start" @click="emit('create', { tutorial: true })">开始创建<UiIcon name="arrow" class="trailing-icon" /></el-button>
        </li>
        <li><strong>在 Agent 中调用</strong><p>启用接口后，会弹出一段给 Agent 的提示词：请求地址、参数格式、凭证从哪个环境变量读取。复制给 Agent 即可调用；之后也可以在「接口文档」中随时查看。</p></li>
      </ol>
    </section>
    <el-card shadow="never"><div class="section-heading"><h3>最近调用</h3><el-button text @click="emit('navigate', 'logs')">全部日志<UiIcon name="arrow" class="trailing-icon" /></el-button></div>
      <el-table :data="logs" empty-text="接口开始接收请求后，最近调用会显示在这里">
        <el-table-column label="接口" min-width="160"><template #default="{ row }">{{ row.apiName || apiName(row.apiId) }}</template></el-table-column>
        <el-table-column label="时间" min-width="175"><template #default="{ row }">{{ formatTime(row.at) }}</template></el-table-column>
        <el-table-column label="结果" width="100"><template #default="{ row }"><el-tag :type="row.ok ? 'success' : 'danger'">{{ row.ok ? '成功' : '失败' }}</el-tag></template></el-table-column>
        <el-table-column label="耗时" width="110"><template #default="{ row }">{{ row.elapsedMs }} ms</template></el-table-column>
        <el-table-column prop="error" label="说明" min-width="200" show-overflow-tooltip />
      </el-table>
    </el-card>
  </div>
</template>
