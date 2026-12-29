<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { onMounted, reactive, ref } from 'vue'
import { confirm, formatTime, request, type TenantRole } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface User {
  username: string; platformAdmin: boolean; createdAt: string; updatedAt: string; lastLoginAt: string | null
  tenants: { code: string; name: string; role: TenantRole }[]
  /** 统一工号: agents of the person with this number act as the account. staffName is from the default tenant's directory. */
  staffNo: string | null; staffName: string | null
  /** For an account without one whose username is a staff number of the directory. */
  suggestedStaff: { staffNo: string; name: string } | null
}
interface AuditRecord { id: number; tenantId: number | null; at: string; username: string; action: string; target: string | null; method: string; path: string; status: number; ok: boolean; error: string | null; client: string | null; requestId: string; channel: 'WEB' | 'AGENT'; staffNo: string | null }

const props = defineProps<{ username: string }>()
const tab = ref<'users' | 'records'>('users')
const users = ref<User[]>([])
const loadingUsers = ref(false)
const editor = reactive({ open: false, reset: undefined as User | undefined, username: '', staffNo: '', password: '', confirm: '', platformAdmin: false, saving: false })
const tenantNames = ref(new Map<number, string>())

async function loadUsers() {
  loadingUsers.value = true
  try { users.value = await request<User[]>('/admin/users') } finally { loadingUsers.value = false }
}

function openEditor(reset?: User) {
  Object.assign(editor, { open: true, reset, username: '', staffNo: '', password: '', confirm: '', platformAdmin: false })
}

const staff = reactive({ open: false, user: undefined as User | undefined, staffNo: '', saving: false })
function openStaff(user: User) {
  Object.assign(staff, { open: true, user, staffNo: user.staffNo ?? user.suggestedStaff?.staffNo ?? '' })
}
async function saveStaff() {
  if (staff.saving || !staff.user) return
  staff.saving = true
  try {
    await request(`/admin/users/${encodeURIComponent(staff.user.username)}/staff-no`, { method: 'PUT', body: { staffNo: staff.staffNo.trim() || null } })
    ElMessage.success(staff.staffNo.trim() ? '统一工号已保存' : '已清空统一工号，该账号不能再通过 agent 使用')
    staff.open = false
    await loadUsers()
  } finally { staff.saving = false }
}

async function setPlatformAdmin(user: User, platformAdmin: boolean) {
  const message = platformAdmin ? `将「${user.username}」设为平台管理员？平台管理员可以管理所有租户、账号和完整导出。`
    : `取消「${user.username}」的平台管理员身份？之后只能进入其作为成员加入的租户。`
  if (!await confirm(message, platformAdmin ? '设为平台管理员' : '取消平台管理员')) return
  await request(`/admin/users/${encodeURIComponent(user.username)}/platform-admin`, { method: 'PUT', body: { platformAdmin } })
  await loadUsers()
}

async function save() {
  if (editor.saving) return
  if (!editor.reset && !editor.username.trim()) return ElMessage.warning('请填写用户名')
  if (editor.password.length < 12) return ElMessage.warning('密码至少 12 位')
  if (editor.password !== editor.confirm) return ElMessage.warning('两次输入的密码不一致')
  editor.saving = true
  try {
    if (editor.reset) {
      await request(`/admin/users/${encodeURIComponent(editor.reset.username)}/password`, { method: 'PUT', body: { password: editor.password } })
      ElMessage.success(`已重置 ${editor.reset.username} 的密码，其登录状态已失效`)
    } else {
      await request('/admin/users', { method: 'POST', body: { username: editor.username.trim(), staffNo: editor.staffNo.trim() || null, password: editor.password, platformAdmin: editor.platformAdmin } })
      ElMessage.success('用户已创建')
    }
    editor.open = false
    await loadUsers()
  } finally { editor.saving = false }
}

async function remove(user: User) {
  if (!await confirm(`删除用户「${user.username}」？该用户将立即退出登录，其接口负责人身份会取消；接口和已有的操作记录会保留。`, '确认删除')) return
  await request(`/admin/users/${encodeURIComponent(user.username)}`, { method: 'DELETE' })
  await loadUsers()
}

const records = ref<AuditRecord[]>([])
const recordUser = ref<string>()
const nextBefore = ref<number | null>(null)
const loadingRecords = ref(false)
let sequence = 0

async function loadRecords(more = false) {
  const current = ++sequence
  loadingRecords.value = true
  try {
    const params = new URLSearchParams({ all: 'true' })
    if (recordUser.value) params.set('username', recordUser.value)
    if (more && nextBefore.value) params.set('before', String(nextBefore.value))
    const page = await request<{ items: AuditRecord[]; nextBefore: number | null }>(`/admin/audit?${params}`)
    if (current !== sequence) return
    records.value = more ? [...records.value, ...page.items] : page.items
    nextBefore.value = page.nextBefore
  } finally { if (current === sequence) loadingRecords.value = false }
}

function showRecords(user?: User) {
  recordUser.value = user?.username
  tab.value = 'records'
  loadRecords()
}

onMounted(() => Promise.all([loadUsers(), loadRecords(),
  request<{ id: number; name: string }[]>('/admin/tenants').then(list => { tenantNames.value = new Map(list.map(tenant => [tenant.id, tenant.name])) })]))
</script>

<template>
  <div class="page-head">
    <h2>账号</h2>
    <el-button v-if="tab === 'users'" type="primary" :disabled="loadingUsers" @click="openEditor()">新增用户</el-button>
  </div>
  <el-tabs v-model="tab">
    <el-tab-pane label="账号列表" name="users">
      <el-card v-loading="loadingUsers" shadow="never">
        <el-table :data="users">
          <el-table-column label="用户名" min-width="150"><template #default="{ row }">{{ row.username }}<el-tag v-if="row.username === props.username" size="small" class="self-tag">当前登录</el-tag></template></el-table-column>
          <el-table-column label="统一工号" min-width="170">
            <template #default="{ row }">
              <template v-if="row.staffNo">{{ row.staffNo }}<span v-if="row.staffName" class="muted staff-name">{{ row.staffName }}</span></template>
              <span v-else class="muted">未绑定</span>
              <div v-if="row.suggestedStaff" class="muted staff-hint">用户名与目录中「{{ row.suggestedStaff.name }}」的工号相同</div>
            </template>
          </el-table-column>
          <el-table-column label="平台管理员" width="110"><template #default="{ row }"><el-tag v-if="row.platformAdmin" type="warning">平台管理员</el-tag><span v-else class="muted">—</span></template></el-table-column>
          <el-table-column label="所属租户" min-width="180">
            <template #default="{ row }">
              <el-tag v-for="tenant in row.tenants" :key="tenant.code" class="tenant-tag" :type="tenant.role === 'ADMIN' ? 'primary' : 'info'">{{ tenant.name }} · {{ tenant.role === 'ADMIN' ? '管理员' : '成员' }}</el-tag>
              <span v-if="!row.tenants.length" class="muted">未加入</span>
            </template>
          </el-table-column>
          <el-table-column label="创建时间" min-width="165"><template #default="{ row }">{{ formatTime(row.createdAt) }}</template></el-table-column>
          <el-table-column label="最近登录" min-width="165"><template #default="{ row }">{{ formatTime(row.lastLoginAt) || '从未登录' }}</template></el-table-column>
          <el-table-column label="密码修改时间" min-width="165"><template #default="{ row }">{{ formatTime(row.updatedAt) }}</template></el-table-column>
          <el-table-column label="操作" width="390" fixed="right">
            <template #default="{ row }">
              <el-button link type="primary" @click="showRecords(row)">操作记录</el-button>
              <el-button link type="primary" @click="openStaff(row)">统一工号</el-button>
              <template v-if="row.username !== props.username">
                <el-button link type="primary" @click="setPlatformAdmin(row, !row.platformAdmin)">{{ row.platformAdmin ? '取消平台管理员' : '设为平台管理员' }}</el-button>
                <el-button link type="primary" @click="openEditor(row)">重置密码</el-button>
                <el-button link type="danger" @click="remove(row)">删除</el-button>
              </template>
            </template>
          </el-table-column>
        </el-table>
      </el-card>
      <p class="muted">平台管理员可以管理所有租户、账号和完整导出，并能进入任何租户。其他账号只能进入作为成员加入的租户，由租户管理员在「成员」中添加。所有修改、测试、同步、导出下载和登录都会记录在「操作记录」中。</p>
    </el-tab-pane>
    <el-tab-pane label="操作记录" name="records">
      <div class="toolbar">
        <el-select v-model="recordUser" clearable placeholder="全部用户" style="width: 200px" @change="loadRecords()">
          <el-option v-for="user in users" :key="user.username" :label="user.username" :value="user.username" />
        </el-select>
        <el-button :loading="loadingRecords" @click="loadRecords()"><UiIcon v-if="!loadingRecords" name="refresh" />刷新</el-button>
      </div>
      <el-card v-loading="loadingRecords" shadow="never">
        <el-table :data="records" empty-text="暂无操作记录">
          <el-table-column label="时间" min-width="165"><template #default="{ row }">{{ formatTime(row.at) }}</template></el-table-column>
          <el-table-column label="用户" min-width="130"><template #default="{ row }">{{ row.username }}<div v-if="row.channel === 'AGENT'" class="muted staff-hint">Agent · 工号 {{ row.staffNo }}</div></template></el-table-column>
          <el-table-column label="租户" min-width="110"><template #default="{ row }">{{ row.tenantId === null ? '平台' : tenantNames.get(row.tenantId) ?? `已删除 #${row.tenantId}` }}</template></el-table-column>
          <el-table-column prop="action" label="操作" min-width="120" />
          <el-table-column label="对象" min-width="200" show-overflow-tooltip><template #default="{ row }">{{ row.target || '—' }}</template></el-table-column>
          <el-table-column label="结果" min-width="150">
            <template #default="{ row }">
              <el-tag :type="row.ok ? 'success' : 'danger'">{{ row.ok ? '成功' : '失败' }}</el-tag>
              <div v-if="row.error" class="muted record-error">{{ row.error }}</div>
            </template>
          </el-table-column>
          <el-table-column label="来源 IP" min-width="120"><template #default="{ row }">{{ row.client && row.client !== 'unknown' ? row.client : '—' }}</template></el-table-column>
          <el-table-column label="请求" min-width="220" show-overflow-tooltip><template #default="{ row }"><span class="method-badge">{{ row.method }}</span>{{ row.path }}</template></el-table-column>
        </el-table>
        <div v-if="nextBefore" style="text-align: center; margin-top: 12px"><el-button :loading="loadingRecords" @click="loadRecords(true)">加载更多</el-button></div>
      </el-card>
    </el-tab-pane>
  </el-tabs>

  <el-dialog v-model="editor.open" :title="editor.reset ? `重置 ${editor.reset.username} 的密码` : '新增用户'" width="440px" :close-on-click-modal="!editor.saving" :close-on-press-escape="!editor.saving" :show-close="!editor.saving">
    <el-form label-width="96px" @submit.prevent="save">
      <el-form-item v-if="!editor.reset" label="用户名" required><el-input v-model="editor.username" maxlength="50" autocomplete="off" placeholder="字母、数字、中文或 _ . @ -" /></el-form-item>
      <el-form-item v-if="!editor.reset" label="统一工号"><el-input v-model="editor.staffNo" maxlength="64" autocomplete="off" placeholder="选填，如 00103741" /><div class="field-help">绑定后，本人的 agent 可以用这个账号管理接口。</div></el-form-item>
      <el-form-item :label="editor.reset ? '新密码' : '初始密码'" required><el-input v-model="editor.password" type="password" show-password autocomplete="new-password" placeholder="至少 12 位" /></el-form-item>
      <el-form-item label="确认密码" required><el-input v-model="editor.confirm" type="password" show-password autocomplete="new-password" /></el-form-item>
      <el-form-item v-if="!editor.reset" label="平台管理员"><el-switch v-model="editor.platformAdmin" /><div class="field-help">一般账号不需要；创建后由租户管理员添加到租户中。</div></el-form-item>
      <el-alert v-if="editor.reset" type="info" :closable="false" title="重置后该用户的登录状态立即失效，需要用新密码重新登录。" />
    </el-form>
    <template #footer><el-button :disabled="editor.saving" @click="editor.open = false">取消</el-button><el-button type="primary" :loading="editor.saving" @click="save">{{ editor.reset ? '重置密码' : '创建' }}</el-button></template>
  </el-dialog>

  <el-dialog v-model="staff.open" :title="`${staff.user?.username} 的统一工号`" width="440px" :close-on-click-modal="!staff.saving" :close-on-press-escape="!staff.saving" :show-close="!staff.saving">
    <el-form label-width="80px" @submit.prevent="saveStaff">
      <el-form-item label="统一工号"><el-input v-model="staff.staffNo" maxlength="64" clearable autocomplete="off" placeholder="如 00103741；留空表示不绑定" />
        <div class="field-help">与身份服务（UAP）返回的工号逐字比较，保留前导零。一个工号只能绑定一个账号。</div></el-form-item>
      <el-alert type="warning" :closable="false" :title="staff.user?.platformAdmin
        ? '这是平台管理员：绑定后，持有该工号有效令牌的 agent 可以管理所有租户的接口。' : '绑定后，持有该工号有效令牌的 agent 拥有这个账号的接口管理权限。'" />
    </el-form>
    <template #footer><el-button :disabled="staff.saving" @click="staff.open = false">取消</el-button><el-button type="primary" :loading="staff.saving" @click="saveStaff">保存</el-button></template>
  </el-dialog>
</template>

<style scoped>
.self-tag { margin-left: 8px; }
.staff-name { margin-left: 6px; }
.staff-hint { font-size: 12px; }
.record-error { overflow-wrap: anywhere; }
.tenant-tag { margin: 2px 6px 2px 0; }
</style>
