<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { confirm, formatTime, request, session, type TenantRole } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface Member { username: string; staffNo: string | null; role: TenantRole; createdAt: string }
interface AuditRecord { id: number; at: string; username: string; action: string; target: string | null; method: string; path: string; ok: boolean; error: string | null; client: string | null; channel: 'WEB' | 'AGENT'; staffNo: string | null }

const props = defineProps<{ username: string }>()
const emit = defineEmits<{ changed: [] }>()
const ROLES = { ADMIN: '管理员', MEMBER: '成员' } as const
const tab = ref<'members' | 'records'>('members')
const members = ref<Member[]>([])
const loading = ref(false)
const editor = reactive({ open: false, mode: 'existing' as 'existing' | 'new', username: '', newUsername: '', staffNo: '', password: '', confirm: '', role: 'MEMBER' as TenantRole, saving: false })
const candidates = ref<string[]>([])
const loadingCandidates = ref(false)
const creating = computed(() => editor.mode === 'new')

async function load() {
  loading.value = true
  try { members.value = await request<Member[]>('/admin/members') } finally { loading.value = false }
}

async function openEditor() {
  Object.assign(editor, { open: true, mode: 'existing', username: '', newUsername: '', staffNo: '', password: '', confirm: '', role: 'MEMBER' })
  candidates.value = []
  loadingCandidates.value = true
  try { candidates.value = (await request<{ username: string }[]>('/admin/members/candidates')).map(user => user.username) } finally { loadingCandidates.value = false }
}

async function add() {
  if (editor.saving) return
  const username = creating.value ? editor.newUsername.trim() : editor.username
  if (!username) return ElMessage.warning(creating.value ? '请填写用户名' : '请选择账号')
  if (creating.value && editor.password.length < 12) return ElMessage.warning('密码至少 12 位')
  if (creating.value && editor.password !== editor.confirm) return ElMessage.warning('两次输入的密码不一致')
  editor.saving = true
  try {
    await request('/admin/members', { method: 'POST', body: { username, role: editor.role, ...(creating.value ? { password: editor.password, staffNo: editor.staffNo.trim() || null } : {}) } })
    ElMessage.success(creating.value ? `账号 ${username} 已创建并加入租户` : '成员已添加')
    editor.open = false
    await load()
  } finally { editor.saving = false }
}

/** Who changed their own membership may no longer read this list: the account is refreshed, which leaves the page if so. */
async function reloadAfter(member: Member) {
  const self = member.username === props.username
  if (self) emit('changed')
  if (!self || session.account?.platformAdmin) await load()
}

async function setRole(member: Member, role: TenantRole) {
  await request(`/admin/members/${encodeURIComponent(member.username)}`, { method: 'PUT', body: { role } })
  await reloadAfter(member)
}

async function remove(member: Member) {
  const self = member.username === props.username
  if (!await confirm(self ? '将自己移出当前租户？移出后将无法再进入该租户。' : `将「${member.username}」移出当前租户？其账号保留，可以重新添加；其在本租户的接口负责人身份会取消，接口保留。`, '确认移出')) return
  await request(`/admin/members/${encodeURIComponent(member.username)}`, { method: 'DELETE' })
  await reloadAfter(member)
}

const records = ref<AuditRecord[]>([])
const nextBefore = ref<number | null>(null)
const loadingRecords = ref(false)
async function loadRecords(more = false) {
  loadingRecords.value = true
  try {
    const params = new URLSearchParams()
    if (more && nextBefore.value) params.set('before', String(nextBefore.value))
    const page = await request<{ items: AuditRecord[]; nextBefore: number | null }>(`/admin/audit?${params}`)
    records.value = more ? [...records.value, ...page.items] : page.items
    nextBefore.value = page.nextBefore
  } finally { loadingRecords.value = false }
}

onMounted(() => Promise.all([load(), loadRecords()]))
</script>

<template>
  <div class="page-head">
    <div><h2>成员</h2><p>「{{ session.tenant?.name }}」的成员。管理员管理全部配置；成员新建接口，修改自己负责的接口及其数据，可以查看和复制其他接口；可以选择但不能修改数据源和连接。</p></div>
    <el-button v-if="tab === 'members'" type="primary" :disabled="loading" @click="openEditor">添加成员</el-button>
  </div>
  <el-tabs v-model="tab">
    <el-tab-pane label="成员列表" name="members">
      <el-card v-loading="loading" shadow="never">
        <el-table :data="members" empty-text="暂无成员，平台管理员可以进入任何租户">
          <el-table-column label="用户名" min-width="150"><template #default="{ row }">{{ row.username }}<el-tag v-if="row.username === props.username" size="small" class="self-tag">当前登录</el-tag></template></el-table-column>
          <el-table-column label="统一工号" min-width="130"><template #default="{ row }"><template v-if="row.staffNo">{{ row.staffNo }}</template><span v-else class="muted">未绑定</span></template></el-table-column>
          <el-table-column label="角色" width="150">
            <template #default="{ row }">
              <el-select :model-value="row.role" size="small" style="width: 110px" @update:model-value="setRole(row, $event)">
                <el-option v-for="(label, role) in ROLES" :key="role" :value="role" :label="label" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="加入时间" min-width="165"><template #default="{ row }">{{ formatTime(row.createdAt) }}</template></el-table-column>
          <el-table-column label="操作" width="100" fixed="right"><template #default="{ row }"><el-button link type="danger" @click="remove(row)">移出</el-button></template></el-table-column>
        </el-table>
      </el-card>
      <p class="muted">添加成员时可以选择已有账号，也可以新建账号；忘记密码、修改统一工号由平台管理员在「账号」中处理。绑定了统一工号的成员，其 agent 可以按同样的角色管理接口。移出或调整角色后立即生效；租户至少保留一名管理员。</p>
    </el-tab-pane>
    <el-tab-pane label="操作记录" name="records">
      <div class="toolbar"><el-button :loading="loadingRecords" @click="loadRecords()"><UiIcon v-if="!loadingRecords" name="refresh" />刷新</el-button></div>
      <el-card v-loading="loadingRecords" shadow="never">
        <el-table :data="records" empty-text="暂无操作记录">
          <el-table-column label="时间" min-width="165"><template #default="{ row }">{{ formatTime(row.at) }}</template></el-table-column>
          <el-table-column label="用户" min-width="130"><template #default="{ row }">{{ row.username }}<div v-if="row.channel === 'AGENT'" class="muted staff-hint">Agent · 工号 {{ row.staffNo }}</div></template></el-table-column>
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

  <el-dialog v-model="editor.open" title="添加成员" width="440px" :close-on-click-modal="!editor.saving" :close-on-press-escape="!editor.saving" :show-close="!editor.saving">
    <el-form label-width="80px" @submit.prevent="add">
      <el-form-item label="账号">
        <el-radio-group v-model="editor.mode"><el-radio-button value="existing">已有账号</el-radio-button><el-radio-button value="new">新建账号</el-radio-button></el-radio-group>
      </el-form-item>
      <el-form-item v-if="!creating" label="选择账号" required>
        <el-select v-model="editor.username" filterable :loading="loadingCandidates" placeholder="选择或搜索用户名" no-data-text="没有可添加的账号，请新建账号" no-match-text="没有匹配的账号，可以新建账号" style="width: 100%">
          <el-option v-for="name in candidates" :key="name" :label="name" :value="name" />
        </el-select>
        <div class="field-help">列出尚未加入本租户的账号。</div>
      </el-form-item>
      <template v-else>
        <el-form-item label="用户名" required><el-input v-model="editor.newUsername" maxlength="50" autocomplete="off" placeholder="如工号；字母、数字、中文或 _ . @ -" /></el-form-item>
        <el-form-item label="统一工号"><el-input v-model="editor.staffNo" maxlength="64" autocomplete="off" placeholder="选填，如 00103741" /><div class="field-help">绑定后，本人的 agent 可以按所选角色管理接口；之后只有平台管理员能修改。</div></el-form-item>
        <el-form-item label="初始密码" required><el-input v-model="editor.password" type="password" show-password autocomplete="new-password" placeholder="至少 12 位，交给对方后由其自行修改" /></el-form-item>
        <el-form-item label="确认密码" required><el-input v-model="editor.confirm" type="password" show-password autocomplete="new-password" /></el-form-item>
      </template>
      <el-form-item label="角色">
        <el-radio-group v-model="editor.role"><el-radio-button value="MEMBER">成员</el-radio-button><el-radio-button value="ADMIN">管理员</el-radio-button></el-radio-group>
      </el-form-item>
    </el-form>
    <template #footer><el-button :disabled="editor.saving" @click="editor.open = false">取消</el-button><el-button type="primary" :loading="editor.saving" @click="add">{{ creating ? '创建并添加' : '添加' }}</el-button></template>
  </el-dialog>
</template>

<style scoped>
.self-tag { margin-left: 8px; }
.staff-hint { font-size: 12px; }
.record-error { overflow-wrap: anywhere; }
</style>
