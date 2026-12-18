<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { confirm, formatBytes, formatTime, request } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface Settings {
  requestDays: number; successDetailDays: number; failureDetailDays: number; authDetailDays: number; syncDays: number; auditDays: number
  sqlDays: number; version: number; updatedAt: string | null
}
interface Counts { requests: number; successDetails: number; failureDetails: number; authDetails: number; syncs: number; audits: number; sqlRequests: number }
interface Cleanup { running: boolean; trigger: 'SCHEDULED' | 'MANUAL' | null; stage: string | null; startedAt: string | null; finishedAt: string | null; removed: Counts; error: string | null }
interface Compression {
  status: 'IDLE' | 'RUNNING' | 'PAUSED' | 'DONE' | 'FAILED'; processed: number; total: number; bytesBefore: number; bytesAfter: number
  startedAt: string | null; updatedAt: string | null; finishedAt: string | null; error: string | null
}
interface State { settings: Settings; cleanup: Cleanup; compression: Compression }

const state = ref<State>()
const form = ref<Settings>()
const loading = ref(false)
const saving = ref(false)
const busy = ref('')
let timer = 0

const fields: { key: keyof Omit<Settings, 'version' | 'updatedAt' | 'sqlDays'>; label: string; help: string }[] = [
  { key: 'requestDays', label: '调用基础日志', help: '时间、接口、结果、耗时、行数和错误摘要；删除后调用日志和统计中不再出现。' },
  { key: 'successDetailDays', label: '成功调用的请求及响应详情', help: '参数、Header、响应预览和各阶段耗时。超过期限只删除详情，调用记录保留。' },
  { key: 'failureDetailDays', label: '失败调用的请求及响应详情', help: '排查问题时最常用，建议比成功调用保留更久。' },
  { key: 'authDetailDays', label: '身份验证详情', help: '每次调用访问身份服务的请求和响应（已脱敏）。' },
  { key: 'syncDays', label: '同步历史', help: '定时同步和人员目录同步的记录；等待处理的人员目录候选不会删除。' },
  { key: 'auditDays', label: '操作审计日志', help: '登录、配置修改、导出和清理等操作记录。' },
]
/** sqlDays 0 keeps SQL calls for good. */
const forever = computed({
  get: () => form.value?.sqlDays === 0,
  set: (value: boolean) => { if (form.value) form.value.sqlDays = value ? 0 : state.value?.settings.sqlDays || 3650 },
})
/** Whether a retention of next days (0: for good) keeps less than one of current days, as the server decides. */
const shorter = (next: number, current: number) => next !== 0 && (current === 0 || next < current)
const labels: Record<keyof Counts, string> = { requests: '调用基础日志', successDetails: '成功调用详情', failureDetails: '失败调用详情',
  authDetails: '身份验证详情', syncs: '同步历史', audits: '操作审计日志', sqlRequests: '自助 SQL 审计记录' }
const statusLabels: Record<Compression['status'], string> = { IDLE: '未开始', RUNNING: '进行中', PAUSED: '已暂停', DONE: '已完成', FAILED: '失败' }

const changed = computed(() => !!state.value && !!form.value && ([...fields.map(field => field.key), 'sqlDays'] as const)
  .some(key => form.value![key] !== state.value!.settings[key]))
const saved = computed(() => {
  const job = state.value?.compression
  return job && job.bytesBefore ? Math.round((1 - job.bytesAfter / job.bytesBefore) * 100) : null
})

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    const next = await request<State>('/admin/log-settings', { silent: quiet })
    if (!form.value || !changed.value) form.value = { ...next.settings }
    state.value = next
  } finally { loading.value = false }
  clearTimeout(timer)
  if (state.value?.cleanup.running || state.value?.compression.status === 'RUNNING') timer = window.setTimeout(() => void load(true).catch(() => {}), 2000)
}

async function save() {
  if (!form.value) return
  // Shortening the audit retention of SQL calls removes records for good: say how many, and ask.
  let confirmSqlShorten = false
  if (state.value && shorter(form.value.sqlDays, state.value.settings.sqlDays)) {
    const counts = await request<Counts>(`/admin/log-settings/preview?sqlDays=${form.value.sqlDays}`)
    const from = state.value.settings.sqlDays === 0 ? '永久保留' : `${state.value.settings.sqlDays} 天`
    if (!await confirm(`自助 SQL 审计记录的保留期限将从${from}缩短为 ${form.value.sqlDays} 天。下一次清理（每小时一次）会删除超出期限的 ${counts.sqlRequests} 条记录及其完整 SQL，删除后无法恢复。`,
      '缩短审计记录保留期限')) return
    confirmSqlShorten = true
  }
  saving.value = true
  try {
    state.value = await request<State>('/admin/log-settings', { method: 'PUT', body: { ...form.value, confirmSqlShorten } })
    form.value = { ...state.value.settings }
    ElMessage.success('已保存，下一次清理（每小时一次）起生效')
  } finally { saving.value = false }
}

async function cleanup() {
  busy.value = 'cleanup'
  try {
    const counts = await request<Counts>('/admin/log-settings/preview')
    const lines = (Object.keys(labels) as (keyof Counts)[]).map(key => `${labels[key]}：${counts[key]} 条`).join('<br>')
    await ElMessageBox.confirm(`按当前已保存的保留期限，将删除：<br>${lines}<br><br>删除后无法恢复。清理在后台分小批进行，不影响接口调用。`,
      '立即清理日志', { type: 'warning', confirmButtonText: '确认清理', dangerouslyUseHTMLString: true })
    state.value = await request<State>('/admin/log-settings/cleanup', { method: 'POST' })
    ElMessage.success('已开始清理')
    await load(true)
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') throw error
  } finally { busy.value = '' }
}

async function compression(action: 'start' | 'pause') {
  busy.value = action
  try {
    state.value = await request<State>(`/admin/log-settings/compression/${action}`, { method: 'POST' })
    await load(true)
  } finally { busy.value = '' }
}

onMounted(() => load())
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="page-head">
    <div><h2>日志与存储</h2><p class="muted">调用日志、请求详情和操作记录的保留期限，以及历史日志详情的压缩。只有平台管理员可以查看和修改。</p></div>
    <div class="page-actions"><el-button :loading="loading" @click="load()"><UiIcon name="refresh" />刷新</el-button></div>
  </div>

  <el-card v-if="form && state" v-loading="loading" shadow="never">
    <template #header><strong>保留期限（天）</strong></template>
    <el-form label-position="top" @submit.prevent="save">
      <div class="form-grid">
        <el-form-item v-for="field in fields" :key="field.key" :label="field.label">
          <el-input-number v-model="form[field.key]" :min="1" :max="3650" />
          <div class="field-help">{{ field.help }}</div>
        </el-form-item>
      </div>
      <el-form-item label="自助 SQL 审计记录" class="audit-retention">
        <div class="audit-controls"><el-switch v-model="forever" active-text="永久保留" /><el-input-number v-if="!forever" v-model="form.sqlDays" :min="1" :max="3650" /></div>
        <div class="field-help">自助 SQL 接口的正式调用和管理页面测试：完整 SQL、调用人工号、操作账号、执行结果和错误，不含查询结果。单独计算，不受上面期限影响（身份验证详情除外）；永久保留时任何清理都不会删除。默认 3650 天。</div>
      </el-form-item>
      <p class="muted">详情的保留期限不能超过调用基础日志。超过期限的详情删除后，调用日志中显示「详情已超过保留期限」，与未记录或无权限查看区分。
        <template v-if="state.settings.updatedAt">上次修改：{{ formatTime(state.settings.updatedAt) }}</template></p>
      <el-button type="primary" :loading="saving" :disabled="!changed" @click="save">保存</el-button>
      <el-button v-if="changed" @click="form = { ...state.settings }">撤销修改</el-button>
    </el-form>
  </el-card>

  <el-card v-if="state" shadow="never" class="section">
    <template #header>
      <div class="card-head"><strong>日志清理</strong>
        <el-button :loading="busy === 'cleanup'" :disabled="state.cleanup.running" @click="cleanup">立即清理</el-button></div>
    </template>
    <p class="muted">每小时按已保存的期限自动清理一次，每批几百条，在批次之间让出给接口调用，不会集中删除导致数据库阻塞。</p>
    <el-descriptions :column="3" border size="small">
      <el-descriptions-item label="状态">{{ state.cleanup.running ? `进行中 · ${state.cleanup.stage}` : state.cleanup.finishedAt ? '已完成' : '尚未运行' }}</el-descriptions-item>
      <el-descriptions-item label="触发方式">{{ state.cleanup.trigger === 'MANUAL' ? '手动' : state.cleanup.trigger === 'SCHEDULED' ? '定时' : '—' }}</el-descriptions-item>
      <el-descriptions-item label="完成时间">{{ state.cleanup.finishedAt ? formatTime(state.cleanup.finishedAt) : '—' }}</el-descriptions-item>
      <el-descriptions-item v-for="(label, key) in labels" :key="key" :label="`已删除${label}`">{{ state.cleanup.removed[key] }} 条</el-descriptions-item>
    </el-descriptions>
    <el-alert v-if="state.cleanup.error" type="error" :title="`上次清理失败：${state.cleanup.error}`" :closable="false" show-icon class="section" />
  </el-card>

  <el-card v-if="state" shadow="never" class="section">
    <template #header>
      <div class="card-head"><strong>历史日志详情压缩</strong>
        <span>
          <el-button v-if="state.compression.status === 'RUNNING'" :loading="busy === 'pause'" @click="compression('pause')">暂停</el-button>
          <el-button v-else type="primary" :loading="busy === 'start'" @click="compression('start')">
            {{ state.compression.status === 'PAUSED' ? '继续' : state.compression.status === 'FAILED' ? '重试' : state.compression.status === 'DONE' ? '再次检查' : '开始压缩' }}
          </el-button>
        </span>
      </div>
    </template>
    <p class="muted">升级后新产生的请求详情和身份验证详情直接压缩保存。升级前的历史详情需要在这里启动后台压缩：每批 300 条，压缩在后台线程进行，可随时暂停和继续，服务重启后自动接着进行。
      压缩不会改变日志内容和查看权限；数据库文件中腾出的空间会被后续写入复用，如需缩小文件请在业务低峰期另行执行 VACUUM。</p>
    <el-progress v-if="state.compression.total" :percentage="Math.min(100, Math.floor(state.compression.processed / state.compression.total * 100))"
                 :status="state.compression.status === 'DONE' ? 'success' : state.compression.status === 'FAILED' ? 'exception' : undefined" />
    <el-descriptions :column="3" border size="small" class="section">
      <el-descriptions-item label="状态">{{ statusLabels[state.compression.status] }}</el-descriptions-item>
      <el-descriptions-item label="已处理">{{ state.compression.processed }} / {{ state.compression.total }} 条调用</el-descriptions-item>
      <el-descriptions-item label="节省空间">{{ saved === null ? '—' : `${saved}%` }}</el-descriptions-item>
      <el-descriptions-item label="压缩前">{{ formatBytes(state.compression.bytesBefore) }}</el-descriptions-item>
      <el-descriptions-item label="压缩后">{{ formatBytes(state.compression.bytesAfter) }}</el-descriptions-item>
      <el-descriptions-item label="完成时间">{{ state.compression.finishedAt ? formatTime(state.compression.finishedAt) : '—' }}</el-descriptions-item>
    </el-descriptions>
    <el-alert v-if="state.compression.error" type="error" :title="`压缩失败：${state.compression.error}`" :closable="false" show-icon class="section" />
  </el-card>
</template>

<style scoped>
.audit-controls { display: flex; align-items: center; gap: 16px; }
.section { margin-top: 16px; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
</style>
