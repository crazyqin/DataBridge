<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { confirm, FIXED_STAFF_FIELD, request, session, STAFF_PARAM_PREFIX, type Datasource, type DirectoryConfig, type StaffMember } from '../api'
interface SharedDirectory { tenantId: number; name: string; snapshotVersion: number; syncedAt: string | null; count: number }
interface DirectoryState {
  config: DirectoryConfig | null; version: number; snapshotVersion: number; syncedAt: string | null; count: number; running: boolean; nextSyncAt: string | null
  shared: boolean; usedByOtherTenants: number; usingShared: boolean; sharedDirectory: SharedDirectory | null
}
interface SyncRecord { id: number; startedAt: string; finishedAt: string | null; trigger: string; status: string; error: string | null; summary: { before: number; after: number; added: number; removed: number; updated: number; changePercent: number } | null }
const state = ref<DirectoryState>()
const form = ref<DirectoryConfig>({ datasourceId: 0, sql: '', cron: '0 0 2 * * *', timezone: 'Asia/Shanghai', scheduled: true, timeoutSeconds: 60, maxRows: 100000, changeThreshold: 20,
  mapping: { staffNo: '工号', name: '姓名', departments: ['org_name_lv1', 'org_name_lv2', 'org_name_lv3', 'org_name_lv4'], employmentUnified: '用工方式_统一工号', employmentLocal: '用工方式_本地', posts: ['岗位1', '岗位2'], extras: [] } })
// The version belongs to the settings in the form: saving them over a newer version is refused (409).
const formVersion = ref(0), pristine = ref('')
function loadForm() {
  if (state.value?.config) form.value = JSON.parse(JSON.stringify(state.value.config))
  form.value.mapping.extras ??= []
  formVersion.value = state.value?.version ?? 0
  pristine.value = JSON.stringify(form.value)
}
const edited = () => JSON.stringify(form.value) !== pristine.value
const sources = ref<Datasource[]>([]), history = ref<SyncRecord[]>([]), historyNext = ref<number | null>(null), members = ref<StaffMember[]>([])
const total = ref(0), page = ref(1), search = ref(''), busy = ref(false), previewRows = ref<StaffMember[]>()
const tab = ref('members'), previewOpen = ref(false), previewTruncated = ref(false)
const candidate = ref<{ id: number; total: number; items: { kind: string; person: StaffMember; previous: StaffMember | null }[] }>()
const candidatePage = ref(1), candidateOpen = ref(false)
const statuses: Record<string, string> = { RUNNING: '同步中', SUCCESS: '成功覆盖', FORCED: '已强制覆盖', PENDING: '差异过大，待处理', FAILED: '失败，保留原目录', SUPERSEDED: '候选批次已失效' }
// A shared directory decides access in other tenants too: its settings, forced overwrites and data source are the platform administrators'.
const locked = computed(() => !!state.value?.shared && !session.account?.platformAdmin)
const stamp = (value: string | null | undefined) => value ? new Date(value).toLocaleString() : '—'
/** A record's extra fields, as name: value. */
const extrasOf = (person: StaffMember) => Object.entries(person.fields ?? {}).filter(([name]) => !FIXED_STAFF_FIELD.test(name))
  .map(([name, value]) => `${name}: ${value ?? '空'}`).join('；')
/**
 * The :_staff_ parameters the settings as edited give realtime SQL (see staffFields on the server). The staff number
 * is not one: SQL has it from the identity service.
 */
const staffParams = computed(() => [{ name: 'name', label: '姓名' },
  ...form.value.mapping.departments.map((_, i) => ({ name: `department_${i + 1}`, label: `部门第 ${i + 1} 层` })),
  { name: 'employment_unified', label: '用工方式（统一）' }, { name: 'employment_local', label: '用工方式（本地）' },
  ...form.value.mapping.posts.map((_, i) => ({ name: `post_${i + 1}`, label: `岗位 ${i + 1}` })),
  ...(form.value.mapping.extras ?? []).filter(extra => extra.name.trim()).map(extra => ({ name: extra.name.trim(), label: extra.label?.trim() || extra.column }))]
  .map(param => ({ ...param, name: STAFF_PARAM_PREFIX + param.name })))
async function loadMembers() {
  const result = await request<{ total: number; items: StaffMember[] }>(`/admin/directory/members?page=${page.value}&pageSize=50&search=${encodeURIComponent(search.value)}`)
  members.value = result.items; total.value = result.total
}
async function refresh() {
  await Promise.all([request<DirectoryState>('/admin/directory').then(value => { state.value = value }),
    request<{ items: SyncRecord[]; nextBefore: number | null }>('/admin/directory/history').then(value => { history.value = value.items; historyNext.value = value.nextBefore }), loadMembers()])
  if (!edited()) loadForm()
}
/** 刷新: settings someone else saved meanwhile replace the ones being edited only if the user agrees. */
async function reload() {
  await refresh()
  if (state.value!.version !== formVersion.value
    && await confirm('目录配置已被其他人修改。载入最新配置会放弃你在本页未保存的修改；取消则保留你的修改，但需要重新载入后才能保存。', '载入最新配置')) loadForm()
}
async function save() {
  busy.value = true
  try { state.value = await request('/admin/directory', { method: 'PUT', body: { ...form.value, version: formVersion.value } }); loadForm(); ElMessage.success('目录配置已保存'); await refresh() }
  finally { busy.value = false }
}
async function preview() {
  busy.value = true
  try { const result = await request<{ rows: StaffMember[]; truncated: boolean }>('/admin/directory/preview', { method: 'POST', body: form.value }); previewRows.value = result.rows; previewTruncated.value = result.truncated; previewOpen.value = true }
  finally { busy.value = false }
}
async function sync() {
  busy.value = true
  try { const result = await request<{ status: string }>('/admin/directory/sync', { method: 'POST' }); ElMessage[result.status === 'PENDING' ? 'warning' : 'success'](result.status === 'PENDING' ? '差异超过阈值，已保留原目录，请查看同步历史' : '人员目录已更新'); tab.value = 'history' }
  finally { await refresh(); busy.value = false }
}
/** Which directory decides access in this tenant; its own settings and staff are kept either way. */
async function useShared(use: boolean) {
  const name = state.value?.sharedDirectory?.name
  const message = use ? `改用「${name}」共享的人员目录？本租户接口的人员授权立即按共享目录判断，自己的目录配置和数据保留，可随时切回。`
    : '改回使用本租户自己的人员目录？人员授权立即按自己的目录判断。'
  if (!await confirm(message, '切换人员目录')) return
  busy.value = true
  try { state.value = await request('/admin/directory/source', { method: 'PUT', body: { useShared: use } }); page.value = 1; await refresh() }
  finally { busy.value = false }
}
async function setShared(shared: boolean) {
  const message = shared ? '将本租户的人员目录共享给所有租户？各租户可选择按它进行人员授权，能看到人员、部门和岗位，看不到同步 SQL 和数据源。'
    : '取消共享本租户的人员目录？'
  if (!await confirm(message, shared ? '共享人员目录' : '取消共享')) return
  busy.value = true
  try { state.value = await request('/admin/directory/sharing', { method: 'PUT', body: { shared } }); ElMessage.success(shared ? '已共享给所有租户' : '已取消共享') }
  finally { busy.value = false }
}
async function inspect(id: number, nextPage = 1) {
  const result = await request<{ total: number; items: { kind: string; person: StaffMember; previous: StaffMember | null }[] }>(`/admin/directory/history/${id}/candidate?page=${nextPage}&pageSize=50`)
  candidate.value = { id, ...result }; candidatePage.value = nextPage; candidateOpen.value = true
}
async function force(id: number) {
  const record = history.value.find(row => row.id === id)
  if (!await confirm(`将使用批次 #${id} 覆盖当前目录：${record?.summary?.before ?? '—'} → ${record?.summary?.after ?? '—'} 人。人员授权立即按新目录判断。`, '强制覆盖人员目录')) return
  busy.value = true
  try { await request(`/admin/directory/history/${id}/force`, { method: 'POST' }); candidateOpen.value = false; ElMessage.success('已强制覆盖人员目录'); await refresh() }
  finally { busy.value = false }
}
async function older() {
  if (historyNext.value === null) return
  const page = await request<{ items: SyncRecord[]; nextBefore: number | null }>(`/admin/directory/history?before=${historyNext.value}`)
  history.value.push(...page.items)
  historyNext.value = page.nextBefore
}
pristine.value = JSON.stringify(form.value)
onMounted(async () => {
  await Promise.all([refresh(), request<Datasource[]>('/admin/datasources').then(value => { sources.value = value })])
})
</script>

<template>
  <div class="page-head"><div><h2>人员目录</h2><p>用于接口的人员授权</p></div><div class="page-actions"><el-button :disabled="busy" @click="reload">刷新</el-button><el-button type="primary" :disabled="!state?.config || state.running || busy" @click="sync">{{ state?.usingShared ? '同步自己的目录' : '立即同步' }}</el-button></div></div>
  <el-card v-if="state && (state.sharedDirectory || session.account?.platformAdmin)" shadow="never" class="directory-source">
    <div v-if="state.sharedDirectory" class="source-row">
      <strong>人员授权依据</strong>
      <el-radio-group :model-value="state.usingShared" :disabled="busy" @update:model-value="useShared($event as boolean)">
        <el-radio-button :value="false">本租户自己的目录</el-radio-button>
        <el-radio-button :value="true">「{{ state.sharedDirectory.name }}」共享的目录</el-radio-button>
      </el-radio-group>
    </div>
    <div v-if="session.account?.platformAdmin && !state.usingShared" class="source-row">
      <strong>共享给所有租户</strong>
      <el-switch :model-value="state.shared" :disabled="busy || !state.config || (state.shared && state.usedByOtherTenants > 0)" @update:model-value="setShared($event as boolean)" />
      <span class="muted">{{ state.shared ? `已共享${state.usedByOtherTenants ? `，${state.usedByOtherTenants} 个租户正在使用，不能取消` : '，暂无租户使用'}` : '全平台同一时间只能共享一个人员目录；其他租户只能看到人员数据，看不到同步 SQL 和数据源。' }}</span>
    </div>
  </el-card>
  <div v-if="state?.usingShared && state.sharedDirectory" class="info-strip">正在使用「{{ state.sharedDirectory.name }}」共享的目录：有效人员 {{ state.sharedDirectory.count }} 人 · 目录版本 {{ state.sharedDirectory.snapshotVersion }} · 最近成功 {{ stamp(state.sharedDirectory.syncedAt) }}</div>
  <div class="info-strip" :class="{ 'muted-strip': state?.usingShared }">{{ state?.usingShared ? '本租户自己的目录（切回后生效）：' : '' }}有效人员 {{ state?.count ?? 0 }} 人 · 目录版本 {{ state?.snapshotVersion ?? 0 }} · 最近成功 {{ stamp(state?.syncedAt) }} · 下次同步 {{ stamp(state?.nextSyncAt) }}</div>
  <el-card shadow="never"><el-tabs v-model="tab">
    <el-tab-pane :label="state?.usingShared ? '人员查询（共享目录）' : '人员查询'" name="members">
      <div class="toolbar"><el-input v-model="search" clearable placeholder="按工号或姓名搜索" style="max-width:360px" @keyup.enter="page = 1; loadMembers()" /><el-button @click="page = 1; loadMembers()">查询</el-button></div>
      <el-table :data="members" empty-text="尚无人员，请配置数据源并立即同步"><el-table-column prop="staffNo" label="工号" min-width="120" /><el-table-column prop="name" label="姓名" min-width="110" /><el-table-column label="部门" min-width="240"><template #default="{ row }">{{ row.department.filter(Boolean).join(' / ') }}</template></el-table-column><el-table-column prop="employmentUnified" label="用工方式 · 统一" min-width="140" /><el-table-column prop="employmentLocal" label="用工方式 · 本地" min-width="140" /><el-table-column label="岗位" min-width="160"><template #default="{ row }">{{ row.posts.join('、') }}</template></el-table-column><el-table-column v-if="members.some(member => extrasOf(member))" label="扩展字段" min-width="200"><template #default="{ row }">{{ extrasOf(row) }}</template></el-table-column></el-table>
      <el-pagination v-model:current-page="page" :total="total" :page-size="50" layout="prev, pager, next, total" @current-change="loadMembers" />
    </el-tab-pane>
    <el-tab-pane label="同步配置" name="config">
      <div v-if="locked" class="info-strip">本目录已共享给所有租户，同步配置、强制覆盖和所用数据源只能由平台管理员修改；立即同步仍可使用。</div>
      <el-form label-position="top" @submit.prevent="save">
        <el-form-item label="人员数据源" required><el-select v-model="form.datasourceId" placeholder="选择已配置的数据源"><el-option v-for="source in sources" :key="source.id" :value="source.id" :label="source.name" /></el-select></el-form-item>
        <el-form-item label="人员查询 SQL" required><el-input v-model="form.sql" type="textarea" :rows="7" placeholder="填写返回工号、姓名、部门、用工方式和岗位的只读 SELECT" /></el-form-item>
        <div class="form-grid"><el-form-item label="工号列"><el-input v-model="form.mapping.staffNo" /></el-form-item><el-form-item label="姓名列"><el-input v-model="form.mapping.name" /></el-form-item><el-form-item label="用工方式 · 统一工号列"><el-input v-model="form.mapping.employmentUnified" /></el-form-item><el-form-item label="用工方式 · 本地列"><el-input v-model="form.mapping.employmentLocal" /></el-form-item></div>
        <div class="form-grid"><el-form-item v-for="(_, index) in form.mapping.departments" :key="index" :label="`部门路径第 ${index + 1} 层结果列`"><el-input v-model="form.mapping.departments[index]" /></el-form-item></div>
        <div class="toolbar"><el-button :disabled="form.mapping.departments.length >= 4" @click="form.mapping.departments.push('')">添加部门层级</el-button><el-button :disabled="form.mapping.departments.length <= 1" @click="form.mapping.departments.pop()">移除末级映射</el-button></div>
        <div class="form-grid"><el-form-item v-for="(_, index) in form.mapping.posts" :key="index" :label="`岗位来源列 ${index + 1}`"><el-input v-model="form.mapping.posts[index]" /></el-form-item></div>
        <div class="toolbar"><el-button :disabled="form.mapping.posts.length >= 2" @click="form.mapping.posts.push('')">添加岗位来源</el-button><el-button :disabled="form.mapping.posts.length <= 1" @click="form.mapping.posts.pop()">移除末项岗位来源</el-button></div>
        <p class="muted">部门按路径合并，空层级保留；岗位合并去重，复合岗位名称完整保留。工号必须是文本，以保留前导零。</p>
        <el-form-item label="扩展字段">
          <div class="extras">
            <div v-for="(extra, index) in form.mapping.extras" :key="index" class="extra-row">
              <el-input v-model="extra.name" placeholder="参数名，如 post_area_id" class="mono"><template #prepend>:{{ STAFF_PARAM_PREFIX }}</template></el-input>
              <el-input v-model="extra.column" placeholder="结果列名" />
              <el-input v-model="extra.label" placeholder="含义，如 数据权限范围" />
              <el-button text @click="form.mapping.extras!.splice(index, 1)">移除</el-button>
            </div>
            <el-button class="add-extra" :disabled="(form.mapping.extras?.length ?? 0) >= 20" @click="(form.mapping.extras ??= []).push({ name: '', column: '' })">添加扩展字段</el-button>
          </div>
          <div class="field-help">在人员查询 SQL 中多返回几列（如数据权限范围 post_area_id），随目录一起同步，结果需为文本。参数名用字母开头的字母、数字和下划线，最多 20 个。</div>
        </el-form-item>
        <div class="identity-hint"><strong>在实时查询中引用</strong><p class="muted">使用外部身份验证的实时查询接口，可以在 SQL 中直接引用调用人在本目录中的字段（按调用人工号匹配，无需开启人员授权），不必再按工号关联人员表；工号本身请用身份参数，如 <code>:_auth_staff_code</code>：</p>
          <div class="param-list"><span v-for="param in staffParams" :key="param.name"><code>:{{ param.name }}</code> {{ param.label }}</span></div>
          <p class="muted">按映射的结果列取值（岗位按来源列分别取，不去重）。
          值都是文本，空值为 NULL；与数字列比较时请转换类型，如 <code>WHERE area_id = :{{ STAFF_PARAM_PREFIX }}post_area_id::numeric</code>，不要用 <code>IS NULL OR</code> 放开全部数据。新增的字段在下一次同步成功后才有值；接口正在使用的字段不能移除。</p></div>
        <el-form-item label="定时同步"><el-switch v-model="form.scheduled" /></el-form-item>
        <div class="form-grid"><el-form-item label="同步 Cron（秒 分 时 日 月 周）"><el-input v-model="form.cron" /><div class="field-help">默认每天 02:00：0 0 2 * * *</div></el-form-item><el-form-item label="时区"><el-input v-model="form.timezone" /></el-form-item><el-form-item label="数量变化保护阈值（%）"><el-input-number v-model="form.changeThreshold" :min="1" :max="100" /></el-form-item><el-form-item label="最大人数"><el-input-number v-model="form.maxRows" :min="1" :max="1000000" /></el-form-item><el-form-item label="查询超时（秒）"><el-input-number v-model="form.timeoutSeconds" :min="1" :max="120" /></el-form-item></div>
        <p class="muted">比较总人数变化、新增人数及移除人数占原目录的比例。超过阈值或返回空目录时保留旧数据，可查看差异后强制覆盖。同步失败继续使用原目录，无有效期限制。立即同步使用已保存的配置。</p>
        <div class="toolbar"><el-button :disabled="busy" @click="preview">预览 SQL 和映射</el-button><el-button type="primary" :loading="busy" :disabled="locked" @click="save">保存配置</el-button></div>
      </el-form>
    </el-tab-pane>
    <el-tab-pane label="同步历史" name="history">
      <el-table :data="history"><el-table-column prop="id" label="批次" width="80" /><el-table-column label="开始时间" min-width="180"><template #default="{ row }">{{ stamp(row.startedAt) }}</template></el-table-column><el-table-column label="触发" width="80"><template #default="{ row }">{{ row.trigger === 'MANUAL' ? '手动' : '定时' }}</template></el-table-column><el-table-column label="结果" min-width="170"><template #default="{ row }">{{ statuses[row.status] || row.status }}</template></el-table-column><el-table-column label="差异 / 原因" min-width="320"><template #default="{ row }"><span v-if="row.summary">{{ row.summary.before }} → {{ row.summary.after }} 人；新增 {{ row.summary.added }}，移除 {{ row.summary.removed }}，变更 {{ row.summary.updated }}；数量变化 {{ row.summary.changePercent.toFixed(1) }}%</span><span v-else>{{ row.error || '—' }}</span></template></el-table-column><el-table-column label="操作" width="140"><template #default="{ row }"><el-button v-if="row.status === 'PENDING'" link type="primary" @click="inspect(row.id)">查看差异与覆盖</el-button></template></el-table-column></el-table>
      <el-button v-if="historyNext !== null" @click="older">加载更早记录</el-button>
    </el-tab-pane>
  </el-tabs></el-card>
  <el-dialog v-model="previewOpen" title="同步预览（不会覆盖目录）" width="min(1000px, 95vw)"><p>最多预览 20 人{{ previewTruncated ? '，还有更多结果' : '' }}。</p><el-table :data="previewRows"><el-table-column prop="staffNo" label="工号" /><el-table-column prop="name" label="姓名" /><el-table-column label="部门" min-width="250"><template #default="{ row }">{{ row.department.filter(Boolean).join(' / ') }}</template></el-table-column><el-table-column label="岗位"><template #default="{ row }">{{ row.posts.join('、') }}</template></el-table-column><el-table-column prop="employmentUnified" label="统一用工" /><el-table-column prop="employmentLocal" label="本地用工" /><el-table-column v-if="previewRows?.some(row => extrasOf(row))" label="扩展字段" min-width="200"><template #default="{ row }">{{ extrasOf(row) }}</template></el-table-column></el-table></el-dialog>
  <el-dialog v-model="candidateOpen" title="待覆盖批次差异" width="min(1000px, 95vw)"><template v-if="candidate"><el-table :data="candidate.items"><el-table-column prop="kind" label="变化" width="80" /><el-table-column prop="person.staffNo" label="工号" /><el-table-column prop="person.name" label="姓名" /><el-table-column label="部门" min-width="250"><template #default="{ row }"><span v-if="row.kind === '变更'">{{ row.previous.department.filter(Boolean).join(' / ') }} → </span>{{ row.person.department.filter(Boolean).join(' / ') }}</template></el-table-column><el-table-column label="岗位"><template #default="{ row }"><span v-if="row.kind === '变更'">{{ row.previous.posts.join('、') }} → </span>{{ row.person.posts.join('、') }}</template></el-table-column><el-table-column label="用工方式（统一 / 本地）" min-width="180"><template #default="{ row }"><span v-if="row.kind === '变更'">{{ row.previous.employmentUnified || '空' }} / {{ row.previous.employmentLocal || '空' }} → </span>{{ row.person.employmentUnified || '空' }} / {{ row.person.employmentLocal || '空' }}</template></el-table-column><el-table-column v-if="candidate.items.some(row => extrasOf(row.person))" label="扩展字段" min-width="200"><template #default="{ row }"><span v-if="row.kind === '变更' && extrasOf(row.previous) !== extrasOf(row.person)">{{ extrasOf(row.previous) || '空' }} → </span>{{ extrasOf(row.person) }}</template></el-table-column></el-table><el-pagination :current-page="candidatePage" :total="candidate.total" :page-size="50" layout="prev, pager, next, total" @current-change="inspect(candidate.id, $event)" /></template><template #footer><el-button @click="candidateOpen = false">保留原目录</el-button><el-button type="danger" :loading="busy" :disabled="state?.running || locked" @click="force(candidate!.id)">强制覆盖此批次</el-button></template></el-dialog>
</template>

<style scoped>
.directory-source { margin-bottom: 12px; }
.source-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.source-row + .source-row { margin-top: 12px; }
.muted-strip { opacity: .7; }
.extras { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.add-extra { align-self: flex-start; }
.param-list { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 4px 0; font-size: 12px; color: var(--el-text-color-secondary); }
.extra-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; }
</style>
