<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { onMounted, reactive, ref } from 'vue'
import { confirm, DEFAULT_TENANT, formatTime, request } from '../api'

interface Tenant {
  id: number; code: string; name: string; status: 'ACTIVE' | 'DISABLED' | 'DELETING'; maxConcurrentQueries: number | null; maxConcurrentSql: number | null; version: number
  createdAt: string; apiCount: number; memberCount: number
}

const emit = defineEmits<{ changed: []; members: [code: string] }>()
const tenants = ref<Tenant[]>([])
const usernames = ref<string[]>([])
const loading = ref(false)
const editor = reactive({ open: false, editing: undefined as Tenant | undefined, code: '', name: '', limited: false, limit: 5, sqlLimited: false, sqlLimit: 3, saving: false,
  // The first administrator: a new account, an existing one, or none yet.
  adminMode: 'new' as 'new' | 'existing' | 'none', adminUsername: '', newUsername: '', newPassword: '' })
const STATUS = { ACTIVE: ['success', '启用'], DISABLED: ['info', '已停用'], DELETING: ['danger', '删除中'] } as const

async function load() {
  loading.value = true
  try { tenants.value = await request<Tenant[]>('/admin/tenants') } finally { loading.value = false }
}

async function openEditor(tenant?: Tenant) {
  Object.assign(editor, { open: true, editing: tenant, code: tenant?.code ?? '', name: tenant?.name ?? '', adminMode: 'new', adminUsername: '',
    newUsername: '', newPassword: '', limited: tenant?.maxConcurrentQueries != null, limit: tenant?.maxConcurrentQueries ?? 5,
    sqlLimited: tenant?.maxConcurrentSql != null, sqlLimit: tenant?.maxConcurrentSql ?? 3 })
  if (!tenant) usernames.value = (await request<{ username: string }[]>('/admin/users')).map(user => user.username)
}

async function save() {
  if (editor.saving) return
  if (!editor.editing && !editor.code.trim()) return ElMessage.warning('请填写租户编码')
  if (!editor.name.trim()) return ElMessage.warning('请填写租户名称')
  if (!editor.editing && editor.adminMode === 'new' && (!editor.newUsername.trim() || editor.newPassword.length < 12)) {
    return ElMessage.warning('请填写管理员用户名和至少 12 位的初始密码')
  }
  if (!editor.editing && editor.adminMode === 'existing' && !editor.adminUsername) return ElMessage.warning('请选择租户管理员')
  editor.saving = true
  try {
    const settings = { name: editor.name.trim(), maxConcurrentQueries: editor.limited ? editor.limit : null, maxConcurrentSql: editor.sqlLimited ? editor.sqlLimit : null }
    if (editor.editing) {
      await request(`/admin/tenants/${editor.editing.id}`, { method: 'PUT', body: { ...settings, version: editor.editing.version } })
    } else {
      await request('/admin/tenants', { method: 'POST', body: { ...settings, code: editor.code.trim(),
        adminUsername: editor.adminMode === 'existing' ? editor.adminUsername : null,
        newAdmin: editor.adminMode === 'new' ? { username: editor.newUsername.trim(), password: editor.newPassword } : null } })
    }
    ElMessage.success(editor.editing ? '租户已保存' : editor.adminMode === 'new' ? `租户已创建，管理员 ${editor.newUsername.trim()} 可以登录了` : '租户已创建')
    editor.open = false
    await load()
    emit('changed')
  } finally { editor.saving = false }
}

async function setStatus(tenant: Tenant, enable: boolean) {
  if (!enable && !await confirm(`停用租户「${tenant.name}」？其开放接口立即停止服务，定时同步暂停，配置只能查看；之后可以重新启用。`, '确认停用')) return
  await request(`/admin/tenants/${tenant.id}/${enable ? 'enable' : 'disable'}`, { method: 'POST' })
  await load()
  emit('changed')
}

async function remove(tenant: Tenant) {
  if (!await confirm(`永久删除租户「${tenant.name}」？其接口、数据、数据源、连接、调用密钥和人员目录都会删除，无法恢复。账号保留；调用日志和操作记录按保留期限自然清理。`, '确认删除')) return
  await request(`/admin/tenants/${tenant.id}`, { method: 'DELETE' })
  ElMessage.success('租户已删除，数据正在后台清理')
  await load()
  emit('changed')
}

onMounted(load)
</script>

<template>
  <div class="page-head">
    <div><h2>租户</h2><p>每个租户独立管理接口、数据、连接、调用密钥和人员目录，互相不可见。</p></div>
    <el-button type="primary" :disabled="loading" @click="openEditor()">新建租户</el-button>
  </div>
  <el-card v-loading="loading" shadow="never">
    <el-table :data="tenants">
      <el-table-column label="租户" min-width="180"><template #default="{ row }"><strong>{{ row.name }}</strong><div class="muted">{{ row.code }}</div></template></el-table-column>
      <el-table-column label="接口路径" min-width="170"><template #default="{ row }"><code>{{ row.id === DEFAULT_TENANT ? '/open/…' : `/open/${row.code}/…` }}</code></template></el-table-column>
      <el-table-column label="状态" width="100"><template #default="{ row }"><el-tag :type="STATUS[row.status as Tenant['status']][0]">{{ STATUS[row.status as Tenant['status']][1] }}</el-tag></template></el-table-column>
      <el-table-column prop="apiCount" label="接口" width="80" />
      <el-table-column prop="memberCount" label="成员" width="80" />
      <el-table-column label="并发上限" width="110"><template #default="{ row }">{{ row.maxConcurrentQueries ?? '默认' }}</template></el-table-column>
      <el-table-column label="自助 SQL 并发" width="120"><template #default="{ row }">{{ row.maxConcurrentSql ?? '默认' }}</template></el-table-column>
      <el-table-column label="创建时间" min-width="165"><template #default="{ row }">{{ formatTime(row.createdAt) }}</template></el-table-column>
      <el-table-column label="操作" width="200" fixed="right">
        <template #default="{ row }">
          <template v-if="row.status !== 'DELETING'">
            <el-button link type="primary" @click="openEditor(row)">编辑</el-button>
            <el-button link type="primary" @click="emit('members', row.code)">成员</el-button>
            <template v-if="row.id !== DEFAULT_TENANT">
              <el-button v-if="row.status === 'ACTIVE'" link type="warning" @click="setStatus(row, false)">停用</el-button>
              <template v-else>
                <el-button link type="primary" @click="setStatus(row, true)">启用</el-button>
                <el-button link type="danger" @click="remove(row)">删除</el-button>
              </template>
            </template>
          </template>
        </template>
      </el-table-column>
    </el-table>
  </el-card>
  <p class="muted">默认空间保留升级前的全部接口，路径不加前缀；其他租户的接口路径固定以 <code>/open/租户编码/</code> 开头，调用方不需要额外的请求头。删除租户前需要先停用。</p>

  <el-dialog v-model="editor.open" :title="editor.editing ? `编辑租户「${editor.editing.name}」` : '新建租户'" width="500px" :close-on-click-modal="!editor.saving" :close-on-press-escape="!editor.saving" :show-close="!editor.saving">
    <el-form label-width="110px" @submit.prevent="save">
      <el-form-item label="租户编码" :required="!editor.editing">
        <el-input v-model="editor.code" :disabled="!!editor.editing" maxlength="32" placeholder="如 sales" />
        <div class="field-help">小写字母开头，可含小写字母、数字和 -。作为接口路径前缀 <code>/open/{{ editor.code || '编码' }}/</code>，创建后不能修改。</div>
      </el-form-item>
      <el-form-item label="租户名称" required><el-input v-model="editor.name" maxlength="100" placeholder="如 销售部" /></el-form-item>
      <template v-if="!editor.editing">
        <el-form-item label="租户管理员">
          <el-radio-group v-model="editor.adminMode">
            <el-radio-button value="new">新建账号</el-radio-button><el-radio-button value="existing">已有账号</el-radio-button><el-radio-button value="none">稍后添加</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <template v-if="editor.adminMode === 'new'">
          <el-form-item label="用户名" required><el-input v-model="editor.newUsername" maxlength="50" autocomplete="off" placeholder="字母、数字、中文或 _ . @ -" /></el-form-item>
          <el-form-item label="初始密码" required><el-input v-model="editor.newPassword" type="password" show-password autocomplete="new-password" placeholder="至少 12 位，交给管理员后由其自行修改" /></el-form-item>
        </template>
        <el-form-item v-else-if="editor.adminMode === 'existing'" label="选择账号" required>
          <el-select v-model="editor.adminUsername" filterable placeholder="选择已有账号" style="width: 100%">
            <el-option v-for="name in usernames" :key="name" :label="name" :value="name" />
          </el-select>
        </el-form-item>
      </template>
      <el-form-item label="限制并发">
        <el-switch v-model="editor.limited" />
        <el-input-number v-if="editor.limited" v-model="editor.limit" :min="1" :max="10000" style="margin-left: 12px" />
        <div class="field-help">该租户同时进行的实时查询、身份验证和星辰转发各自的上限；不设置时使用 MAX_CONCURRENT_QUERIES。各租户分别计数，互不占用。</div>
      </el-form-item>
      <el-form-item label="自助 SQL 并发">
        <el-switch v-model="editor.sqlLimited" />
        <el-input-number v-if="editor.sqlLimited" v-model="editor.sqlLimit" :min="1" :max="1000" style="margin-left: 12px" />
        <div class="field-help">该租户的自助 SQL 接口同时执行的上限；不设置时使用「自助 SQL 设置」中的租户默认值。同时还受每个数据库和每人的上限约束。</div>
      </el-form-item>
    </el-form>
    <template #footer><el-button :disabled="editor.saving" @click="editor.open = false">取消</el-button><el-button type="primary" :loading="editor.saving" @click="save">保存</el-button></template>
  </el-dialog>
</template>
