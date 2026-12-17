<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { formatBytes, formatMs, formatTimeInZone, request, SYNC_STAGES, type Api, type SyncStats } from '../api'

interface SyncLog {
  id: number
  startedAt: string
  finishedAt: string | null
  trigger: 'MANUAL' | 'SCHEDULED'
  status: 'RUNNING' | 'SUCCESS' | 'FAILED'
  rowCount: number | null
  error: string | null
  stats: SyncStats | null
}

const props = defineProps<{ api: Api }>()
const emit = defineEmits<{ close: [] }>()
const items = ref<SyncLog[]>([])
const nextBefore = ref<number | null>(null)
const loading = ref(false)
const detail = ref<SyncLog>()
let timer = 0

async function load(more = false, quiet = false) {
  if (!quiet) loading.value = true
  try {
    const query = more && nextBefore.value ? `?before=${nextBefore.value}` : ''
    const page = await request<{ items: SyncLog[]; nextBefore: number | null }>(`/admin/apis/${props.api.id}/sync-history${query}`, { silent: quiet })
    items.value = more ? [...items.value, ...page.items] : page.items
    nextBefore.value = page.nextBefore
    if (detail.value) detail.value = items.value.find(item => item.id === detail.value!.id) ?? detail.value
  } finally {
    loading.value = false
  }
  // A running sync is followed until it ends.
  clearTimeout(timer)
  if (items.value.some(item => item.status === 'RUNNING')) timer = window.setTimeout(() => void load(false, true).catch(() => {}), 2000)
}

const stageLabel = (stage: string | null | undefined) => stage ? SYNC_STAGES[stage as SyncStats['stage']] ?? stage : '—'

function elapsed(row: SyncLog): string {
  if (row.stats) return formatMs(row.stats.totalMs)
  if (!row.finishedAt) return '—'
  return formatMs(Math.max(0, new Date(row.finishedAt).getTime() - new Date(row.startedAt).getTime()))
}

function progress(stats: SyncStats): number {
  if (!stats.rows) return 0
  if (stats.stage === 'write') return Math.round(stats.written / stats.rows * 100)
  return stats.stage === 'index' || stats.stage === 'switch' || stats.stage === 'done' ? 100 : 0
}

/** The stages in order, with what is left of the total: time left to other requests between transactions. */
const stages = computed(() => {
  const stats = detail.value?.stats
  if (!stats) return []
  const parts = [
    { label: '数据库连接', ms: stats.connectMs, note: '等待连接池及建立连接' },
    { label: 'PostgreSQL 查询', ms: stats.queryMs, note: '执行 SQL 及读取结果' },
    { label: '数据预处理', ms: stats.prepareMs, note: '数据转换、唯一键计算、排序及重复校验' },
    { label: '快照写入', ms: stats.writeMs, note: 'SQLite 事务写入数据行' },
    { label: '筛选索引', ms: stats.indexMs, note: '筛选键计算、排序及写入' },
    { label: 'WAL 等待', ms: stats.waitMs, note: '等待日志回写及写入节流' },
    { label: '快照切换', ms: stats.switchMs, note: '新快照生效' },
  ]
  const other = Math.max(0, stats.totalMs - parts.reduce((sum, part) => sum + part.ms, 0))
  return [...parts, { label: '让出给其他请求', ms: other, note: '批次之间处理其他接口请求的时间' }]
    .map(part => ({ ...part, share: stats.totalMs ? Math.round(part.ms / stats.totalMs * 100) : 0 }))
})

onMounted(() => load())
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <el-dialog :model-value="true" :title="`${api.name} · 同步详情`" width="980px" @close="emit('close')">
    <div class="toolbar"><el-button :loading="loading" @click="load()">刷新</el-button></div>
    <el-table v-loading="loading" :data="items" stripe max-height="520" empty-text="暂无同步记录">
      <el-table-column :label="`开始时间 (${api.cronTimezone})`" min-width="190">
        <template #default="{ row }">{{ formatTimeInZone(row.startedAt, api.cronTimezone!) }}</template>
      </el-table-column>
      <el-table-column label="触发方式" width="86"><template #default="{ row }">{{ row.trigger === 'SCHEDULED' ? '定时' : '手动' }}</template></el-table-column>
      <el-table-column label="状态" width="170">
        <template #default="{ row }">
          <el-tag :type="row.status === 'SUCCESS' ? 'success' : row.status === 'FAILED' ? 'danger' : 'info'">
            {{ row.status === 'SUCCESS' ? '成功' : row.status === 'FAILED' ? '失败' : '进行中' }}
          </el-tag>
          <span v-if="row.status === 'RUNNING' && row.stats" class="muted stage">{{ stageLabel(row.stats.stage) }}</span>
          <el-progress v-if="row.status === 'RUNNING' && row.stats" :percentage="progress(row.stats)" :stroke-width="6" />
          <span v-if="row.status === 'FAILED' && row.stats?.failedStage" class="muted stage">失败于{{ stageLabel(row.stats.failedStage) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="耗时" width="100"><template #default="{ row }">{{ elapsed(row) }}</template></el-table-column>
      <el-table-column label="行数" width="90"><template #default="{ row }">{{ row.rowCount ?? row.stats?.rows ?? '—' }}</template></el-table-column>
      <el-table-column label="写入速度" width="110">
        <template #default="{ row }">{{ row.stats?.rowsPerSecond ? `${row.stats.rowsPerSecond} 行/秒` : '—' }}</template>
      </el-table-column>
      <el-table-column prop="error" label="错误详情" min-width="160" show-overflow-tooltip />
      <el-table-column label="" width="92" fixed="right">
        <template #default="{ row }">
          <el-button v-if="row.stats" link type="primary" @click="detail = row">查看详情</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div v-if="nextBefore" style="text-align: center; margin-top: 12px"><el-button :loading="loading" @click="load(true)">加载更多</el-button></div>

    <el-dialog v-if="detail?.stats" :model-value="true" title="同步分阶段统计" width="680px" append-to-body @close="detail = undefined">
      <el-descriptions :column="3" border size="small">
        <el-descriptions-item label="状态">{{ detail.status === 'RUNNING' ? `进行中 · ${stageLabel(detail.stats.stage)}` : detail.status === 'SUCCESS' ? '成功' : '失败' }}</el-descriptions-item>
        <el-descriptions-item label="总耗时">{{ formatMs(detail.stats.totalMs) }}</el-descriptions-item>
        <el-descriptions-item label="同步行数">{{ detail.stats.rows }}</el-descriptions-item>
        <el-descriptions-item label="已写入">{{ detail.stats.written }} 行</el-descriptions-item>
        <el-descriptions-item label="写入批次">{{ detail.stats.batches }}</el-descriptions-item>
        <el-descriptions-item label="每秒行数">{{ detail.stats.rowsPerSecond ?? '—' }}</el-descriptions-item>
        <el-descriptions-item label="WAL 峰值">{{ formatBytes(detail.stats.walPeakBytes) }}</el-descriptions-item>
        <el-descriptions-item label="失败阶段">{{ stageLabel(detail.stats.failedStage) }}</el-descriptions-item>
        <el-descriptions-item label="旧数据清理">{{ detail.stats.cleanupMs === null ? (detail.status === 'SUCCESS' ? '进行中' : '—') : formatMs(detail.stats.cleanupMs) }}</el-descriptions-item>
      </el-descriptions>
      <el-table :data="stages" size="small" style="margin-top: 12px">
        <el-table-column prop="label" label="阶段" width="140" />
        <el-table-column label="耗时" width="110"><template #default="{ row }">{{ formatMs(row.ms) }}</template></el-table-column>
        <el-table-column label="占比" min-width="150">
          <template #default="{ row }"><el-progress :percentage="row.share" :stroke-width="8" /></template>
        </el-table-column>
        <el-table-column prop="note" label="说明" min-width="200" />
      </el-table>
      <p class="muted note">各阶段依次进行，耗时不重复计算；总耗时从同步开始到新快照生效。旧数据清理在新快照生效后异步进行，单独统计。</p>
      <p v-if="detail.error" class="error">{{ detail.error }}</p>
    </el-dialog>
  </el-dialog>
</template>

<style scoped>
.stage { margin-left: 6px; font-size: 12px; }
.note { margin-top: 10px; font-size: 12px; }
.error { color: var(--el-color-danger); white-space: pre-wrap; }
</style>
