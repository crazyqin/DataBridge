<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { formatBytes, formatMs, formatTime, MODE_LABELS, request, SYNC_STAGES, type Mode, type SyncStats } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface Delay { p50: number; p99: number; max: number }
interface FlightStats { calls: number; duplicates: number; joined: number; peak: number; since: string }
interface State {
  at: string
  storage: { dbBytes: number; freePagesBytes: number; wal: { logBytes: number | null; pendingBytes: number | null; fileBytes: number }; disk: { freeBytes: number; totalBytes: number } | null }
  process: { uptimeSeconds: number; rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; heapLimitBytes: number; externalBytes: number
    eventLoop: { current: Delay; lastMinute: Delay & { at: string | null }; maxSinceStart: number } }
  checkpoint: { state: 'running' | 'restarting' | 'fallback' | 'stopped'; passes: number; lastPassAt: string | null; lastPassMs: number
    lastPassPages: number; restarts: number; lastError: string | null; waiting: number; warnings: number } | null
  tasks: {
    syncs: { apiId: number; stage: SyncStats['stage']; rows: number; written: number; elapsedMs: number }[]
    indexBuilds: { apiId: number; field: string; built: number; rows: number }[]
    cleanups: number[]; apiRemovals: number[]; tenantDeletions: number[]
    logCleanup: { running: boolean; stage: string | null }; logCompression: { status: string; processed: number; total: number }
    exports: { id: string; tenantId: number | null; detail: string }[]
    backups: { id: number; stage: string | null }[]
  }
  pools: { id: number; name: string | null; tenant: string | null; total: number; idle: number; waiting: number; max: number; busy: number; connectFailures: number; queryTimeouts: number }[]
  latency: { since: string; computedAt: string; apis: { apiId: number | null; name: string | null; tenant: string | null; mode: string | null; calls: number; failed: number
    p50: number; p95: number; p99: number; max: number; flights: FlightStats | null }[] }
}
interface Storage {
  computedAt: string | null; tookMs: number | null; running: boolean; error: string | null
  report: { objects: { name: string; table: string; type: string; bytes: number; used: number }[]
    details: { table: string; rows: number; compressed: number; storedBytes: number; jsonBytes: number }[] } | null
}

const state = ref<State>()
const storage = ref<Storage>()
const loading = ref(false)
const auto = ref(true)
let timer = 0
let disposed = false

const checkpointLabels = { running: '运行中', restarting: '重启中（暂由提交时回写）', fallback: '已停用（由提交时回写）', stopped: '已停止' }
const apiName = (id: number) => state.value?.latency.apis.find(api => api.apiId === id)?.name ?? `#${id}`

/** Tables with their indexes, largest first. */
const tables = computed(() => {
  const totals = new Map<string, { table: string; bytes: number; indexBytes: number }>()
  for (const object of storage.value?.report?.objects ?? []) {
    const entry = totals.get(object.table) ?? totals.set(object.table, { table: object.table, bytes: 0, indexBytes: 0 }).get(object.table)!
    if (object.type === 'index' || object.name !== object.table) entry.indexBytes += object.bytes
    else entry.bytes += object.bytes
  }
  return [...totals.values()].sort((a, b) => b.bytes + b.indexBytes - a.bytes - a.indexBytes).slice(0, 12)
})
const details = computed(() => {
  const rows = storage.value?.report?.details ?? []
  const stored = rows.reduce((sum, row) => sum + row.storedBytes, 0), json = rows.reduce((sum, row) => sum + row.jsonBytes, 0)
  return { rows, stored, json, saved: json ? Math.round((1 - stored / json) * 100) : null }
})
const diskUse = computed(() => {
  const disk = state.value?.storage.disk
  return disk && disk.totalBytes ? Math.round((1 - disk.freeBytes / disk.totalBytes) * 100) : null
})
const uptime = (seconds: number) => seconds < 3600 ? `${Math.floor(seconds / 60)} 分钟` : seconds < 86_400 ? `${(seconds / 3600).toFixed(1)} 小时` : `${(seconds / 86_400).toFixed(1)} 天`

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    const [next, report] = await Promise.all([request<State>('/admin/monitor', { silent: quiet }), request<Storage>('/admin/monitor/storage', { silent: quiet })])
    state.value = next
    storage.value = report
  } finally { loading.value = false }
  schedule()
}
function schedule() {
  clearTimeout(timer)
  if (disposed) return // left while a request was on its way
  if (auto.value || storage.value?.running) timer = window.setTimeout(() => void load(true).catch(() => schedule()), storage.value?.running ? 2000 : 10_000)
}
async function refreshStorage() {
  storage.value = await request<Storage>('/admin/monitor/storage', { method: 'POST' })
  schedule()
}

onMounted(() => load())
onBeforeUnmount(() => { disposed = true; clearTimeout(timer) })
</script>

<template>
  <div class="page-head">
    <div><h2>运行监控</h2><p class="muted">数据库存储、服务运行、后台任务、数据源连接池和接口响应耗时。只有平台管理员可以查看；与工作台的业务统计分开。</p></div>
    <div class="page-actions">
      <el-switch v-model="auto" active-text="每 10 秒刷新" @change="schedule" />
      <el-button :loading="loading" @click="load()"><UiIcon name="refresh" />刷新</el-button>
    </div>
  </div>

  <template v-if="state">
    <div class="monitor-grid">
      <el-card shadow="never">
        <template #header><strong>数据库存储</strong></template>
        <dl class="facts">
          <div><dt>主数据库文件</dt><dd>{{ formatBytes(state.storage.dbBytes) }}</dd></div>
          <div><dt>其中空闲页面</dt><dd>{{ formatBytes(state.storage.freePagesBytes) }}</dd></div>
          <div><dt>WAL 文件大小</dt><dd>{{ formatBytes(state.storage.wal.fileBytes) }}</dd></div>
          <div><dt>WAL 当前日志 / 未回写</dt><dd>{{ formatBytes(state.storage.wal.logBytes) }} / {{ formatBytes(state.storage.wal.pendingBytes) }}</dd></div>
          <div v-if="state.storage.disk" class="wide"><dt>磁盘剩余</dt><dd>{{ formatBytes(state.storage.disk.freeBytes) }} / {{ formatBytes(state.storage.disk.totalBytes) }}
            <el-progress v-if="diskUse !== null" :percentage="diskUse" :status="diskUse > 90 ? 'exception' : diskUse > 80 ? 'warning' : undefined" :stroke-width="8" /></dd></div>
        </dl>
        <p class="muted">WAL 文件在日志重新开始后保留原有长度（上限 16 MiB）；「未回写」才是尚未写回主库的数据。空闲页面会被后续写入复用。</p>
      </el-card>

      <el-card shadow="never">
        <template #header><strong>服务运行</strong></template>
        <dl class="facts">
          <div><dt>已运行</dt><dd>{{ uptime(state.process.uptimeSeconds) }}</dd></div>
          <div><dt>进程内存（RSS）</dt><dd>{{ formatBytes(state.process.rssBytes) }}</dd></div>
          <div><dt>Node.js 堆内存</dt><dd>{{ formatBytes(state.process.heapUsedBytes) }} / {{ formatBytes(state.process.heapLimitBytes) }}</dd></div>
          <div><dt>事件循环延迟（本分钟）</dt><dd>P50 {{ state.process.eventLoop.current.p50 }} · P99 {{ state.process.eventLoop.current.p99 }} · 最大 {{ state.process.eventLoop.current.max }} ms</dd></div>
          <div><dt>上一分钟</dt><dd>P99 {{ state.process.eventLoop.lastMinute.p99 }} · 最大 {{ state.process.eventLoop.lastMinute.max }} ms</dd></div>
          <div><dt>启动以来最大阻塞</dt><dd>{{ state.process.eventLoop.maxSinceStart }} ms</dd></div>
        </dl>
        <template v-if="state.checkpoint">
          <h4>WAL 回写线程</h4>
          <dl class="facts">
            <div><dt>状态</dt><dd><el-tag :type="state.checkpoint.state === 'running' ? 'success' : 'warning'">{{ checkpointLabels[state.checkpoint.state] }}</el-tag></dd></div>
            <div><dt>最近一次回写</dt><dd>{{ state.checkpoint.lastPassAt ? `${formatTime(state.checkpoint.lastPassAt)} · ${state.checkpoint.lastPassMs} ms` : '—' }}</dd></div>
            <div><dt>累计回写次数</dt><dd>{{ state.checkpoint.passes }}</dd></div>
            <div><dt>等待回写的批量任务</dt><dd>{{ state.checkpoint.waiting }}</dd></div>
            <div><dt>重启次数 / 积压告警</dt><dd>{{ state.checkpoint.restarts }} / {{ state.checkpoint.warnings }}</dd></div>
            <div v-if="state.checkpoint.lastError" class="wide"><dt>最近错误</dt><dd>{{ state.checkpoint.lastError }}</dd></div>
          </dl>
        </template>
      </el-card>
    </div>

    <el-card shadow="never" class="section">
      <template #header><strong>后台任务</strong></template>
      <el-empty v-if="!state.tasks.syncs.length && !state.tasks.indexBuilds.length && !state.tasks.cleanups.length && !state.tasks.apiRemovals.length
        && !state.tasks.tenantDeletions.length && !state.tasks.logCleanup.running && state.tasks.logCompression.status !== 'RUNNING' && !state.tasks.exports.length
        && !state.tasks.backups.length"
        description="当前没有运行中的后台任务" :image-size="60" />
      <ul class="tasks">
        <li v-for="sync in state.tasks.syncs" :key="`s${sync.apiId}`">快照同步 · {{ apiName(sync.apiId) }} · {{ SYNC_STAGES[sync.stage] }}
          <span v-if="sync.rows">· 已写入 {{ sync.written }} / {{ sync.rows }} 行</span> · 已用 {{ formatMs(sync.elapsedMs) }}</li>
        <li v-for="build in state.tasks.indexBuilds" :key="`i${build.apiId}`">筛选索引构建 · {{ apiName(build.apiId) }} · {{ build.field }} · {{ build.built }} / {{ build.rows }} 行</li>
        <li v-for="id in state.tasks.cleanups" :key="`c${id}`">旧快照清理 · {{ apiName(id) }}</li>
        <li v-for="id in state.tasks.apiRemovals" :key="`r${id}`">删除接口数据 · #{{ id }}</li>
        <li v-for="id in state.tasks.tenantDeletions" :key="`t${id}`">删除租户数据 · #{{ id }}</li>
        <li v-if="state.tasks.logCleanup.running">日志清理 · {{ state.tasks.logCleanup.stage }}</li>
        <li v-if="state.tasks.logCompression.status === 'RUNNING'">历史日志压缩 · {{ state.tasks.logCompression.processed }} / {{ state.tasks.logCompression.total }}</li>
        <li v-for="backup in state.tasks.backups" :key="`b${backup.id}`">在线备份 · {{ backup.stage ?? '准备中' }}</li>
        <li v-for="job in state.tasks.exports" :key="job.id">{{ job.tenantId === null ? '完整导出' : `租户导出 #${job.tenantId}` }} · {{ job.detail }}</li>
      </ul>
    </el-card>

    <el-card shadow="never" class="section">
      <template #header><strong>数据源连接池</strong></template>
      <el-table :data="state.pools" size="small" empty-text="当前没有打开的连接池（数据源首次被调用时创建）">
        <el-table-column label="数据源" min-width="160"><template #default="{ row }">{{ row.name ?? `#${row.id}` }} <span class="muted">{{ row.tenant }}</span></template></el-table-column>
        <el-table-column label="连接（在用 / 总数 / 上限）" min-width="170"><template #default="{ row }">{{ row.total - row.idle }} / {{ row.total }} / {{ row.max }}</template></el-table-column>
        <el-table-column prop="idle" label="空闲" width="70" />
        <el-table-column prop="waiting" label="等待连接" width="90" />
        <el-table-column prop="busy" label="连接繁忙" width="90" />
        <el-table-column prop="connectFailures" label="连接失败" width="90" />
        <el-table-column prop="queryTimeouts" label="查询超时" width="90" />
      </el-table>
      <p class="muted">次数自连接池创建（服务启动或数据源修改）起累计。「连接繁忙」表示所有连接都在使用且等待超时。</p>
    </el-card>

    <el-card shadow="never" class="section">
      <template #header><strong>接口响应耗时（最近 24 小时）</strong> <span class="muted">统计于 {{ formatTime(state.latency.computedAt) }}，每分钟更新</span></template>
      <el-table :data="state.latency.apis" size="small" max-height="460" empty-text="最近 24 小时没有调用">
        <el-table-column label="接口" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">{{ row.apiId === null ? '未匹配接口' : row.name ?? `已删除接口 #${row.apiId}` }} <span class="muted">{{ row.tenant }}</span></template>
        </el-table-column>
        <el-table-column label="模式" width="110"><template #default="{ row }">{{ MODE_LABELS[row.mode as Mode] ?? row.mode ?? '—' }}</template></el-table-column>
        <el-table-column prop="calls" label="调用" width="80" />
        <el-table-column label="失败" width="80"><template #default="{ row }">{{ row.failed }}</template></el-table-column>
        <el-table-column label="P50" width="80"><template #default="{ row }">{{ row.p50 }} ms</template></el-table-column>
        <el-table-column label="P95" width="80"><template #default="{ row }">{{ row.p95 }} ms</template></el-table-column>
        <el-table-column label="P99" width="90"><template #default="{ row }">{{ row.p99 }} ms</template></el-table-column>
        <el-table-column label="最大" width="90"><template #default="{ row }">{{ row.max }} ms</template></el-table-column>
        <el-table-column label="重复请求（启动以来）" min-width="170">
          <template #default="{ row }">
            <span v-if="row.flights">{{ row.flights.duplicates }} / {{ row.flights.calls }}<span v-if="row.flights.joined"> · 合并 {{ row.flights.joined }}</span>
              <span v-if="row.flights.peak > 1" class="muted"> · 最多同时 {{ row.flights.peak }}</span></span>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
      </el-table>
      <p class="muted">「重复请求」统计实时查询中与正在执行的请求参数、身份完全相同的调用，较多时可能是 Agent 重试；可在接口设置中开启「合并相同的并发请求」。</p>
    </el-card>

    <el-card shadow="never" class="section">
      <template #header>
        <div class="card-head"><strong>表空间与日志压缩</strong>
          <el-button :loading="storage?.running" @click="refreshStorage">重新统计</el-button></div>
      </template>
      <p class="muted">需要读取整个数据库，在后台线程中进行，不影响接口调用；结果保留到下次统计。
        <template v-if="storage?.computedAt">上次统计：{{ formatTime(storage.computedAt) }}，耗时 {{ formatMs(storage.tookMs) }}。</template></p>
      <el-alert v-if="storage?.error" type="error" :title="storage.error" :closable="false" show-icon />
      <template v-if="storage?.report">
        <el-table :data="tables" size="small">
          <el-table-column prop="table" label="表" min-width="180" />
          <el-table-column label="数据" width="120"><template #default="{ row }">{{ formatBytes(row.bytes) }}</template></el-table-column>
          <el-table-column label="索引" width="120"><template #default="{ row }">{{ formatBytes(row.indexBytes) }}</template></el-table-column>
          <el-table-column label="合计" width="120"><template #default="{ row }">{{ formatBytes(row.bytes + row.indexBytes) }}</template></el-table-column>
        </el-table>
        <h4>日志详情</h4>
        <dl class="facts">
          <div v-for="row in details.rows" :key="row.table"><dt>{{ row.table === 'request_detail_log' ? '请求及响应详情' : '身份验证详情' }}</dt>
            <dd>{{ row.rows }} 条，其中压缩 {{ row.compressed }} 条 · 存储 {{ formatBytes(row.storedBytes) }} / 原文 {{ formatBytes(row.jsonBytes) }}</dd></div>
          <div><dt>压缩节省</dt><dd>{{ details.saved === null ? '—' : `${details.saved}%（${formatBytes(details.json - details.stored)}）` }}</dd></div>
        </dl>
      </template>
    </el-card>
  </template>
</template>

<style scoped>
.monitor-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; }
.section { margin-top: 16px; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 20px; margin: 0 0 12px; font-size: 13px; }
.facts .wide { grid-column: 1 / -1; }
.facts dt { color: var(--muted); font-size: 12px; margin-bottom: 4px; }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.tasks { margin: 0; padding-left: 18px; line-height: 2; font-size: 13px; }
h4 { margin: 16px 0 10px; }
</style>
