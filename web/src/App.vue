<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { clearTestCredentials, DEFAULT_TENANT, request, session, type Account, type LogWindow, type TenantRef } from './api'
import Apis from './views/Apis.vue'
import ApiDocs from './views/ApiDocs.vue'
import Keys from './views/Keys.vue'
import Logs from './views/Logs.vue'
import Rows from './views/Rows.vue'
import Connections from './views/Connections.vue'
import Overview from './views/Overview.vue'
import UiIcon from './components/UiIcon.vue'
import UserMenu from './components/UserMenu.vue'
import Exports from './views/Exports.vue'
import Directory from './views/Directory.vue'
import AccessRuleSets from './views/AccessRuleSets.vue'
import Members from './views/Members.vue'
import Tenants from './views/Tenants.vue'
import Users from './views/Users.vue'
import SqlSettings from './views/SqlSettings.vue'
import AgentSettings from './views/AgentSettings.vue'
import LogSettings from './views/LogSettings.vue'
import Monitor from './views/Monitor.vue'
import Backups from './views/Backups.vue'
import TourCenter from './views/TourCenter.vue'
import { loadTour, onTourStep, setStep, stepTitle, tour, tourStarted } from './tour'
import { AGENT_STEP, HELLO_STEPS } from './tour-logic.ts'

const pages = { overview: '工作台', apis: '接口管理', 'access-rules': '授权规则', docs: '接口文档', rows: '数据维护', logs: '调用日志', connections: '连接', directory: '人员目录', keys: '调用密钥', members: '成员', tenants: '租户', users: '账号', 'sql-settings': '自助 SQL 设置', 'agent-settings': 'Agent 管理', 'log-settings': '日志与存储', monitor: '运行监控', backups: '数据库备份', exports: '完整导出', 'tenant-exports': '导出本租户数据' } as const
type Page = keyof typeof pages
const workspace = ['overview', 'apis', 'access-rules', 'docs', 'rows', 'logs'] as const
const icons = { overview: 'overview', apis: 'apis', 'access-rules': 'shield', docs: 'logs', rows: 'rows', logs: 'logs', connections: 'connections', directory: 'user', keys: 'keys', members: 'users', tenants: 'tenants', users: 'shield', 'sql-settings': 'sources', 'agent-settings': 'bridge', 'log-settings': 'logs', monitor: 'activity', backups: 'sources', exports: 'exports', 'tenant-exports': 'exports' } as const
// Menus follow the role; the server checks every request anyway.
const settings = computed(() => session.tenant?.role === 'ADMIN' ? ['connections', 'directory', 'keys', 'members'] as const : [])
const platform = computed(() => session.account?.platformAdmin ? ['monitor', 'tenants', 'users', 'sql-settings', 'agent-settings', 'log-settings', 'backups'] as const : [])
const allowed = computed<Page[]>(() => session.tenant
  ? [...workspace, ...settings.value, ...platform.value, ...(session.account?.platformAdmin ? ['exports' as const] : []),
    ...(session.tenant.role === 'ADMIN' ? ['tenant-exports' as const] : [])]
  : [...platform.value])

const username = computed(() => session.account?.username)
const checking = ref(true)
const page = ref<Page>('overview')
const createApi = ref<{ tutorial?: boolean; apiId?: number | null }>()
// Pages the tour opens again with new settings are rebuilt.
const pageKey = ref(0)
const docsFocus = ref<{ path: string; method: string }>()
const failedWindow = ref<LogWindow>()
const showDatabases = ref(false)
function navigate(next: Page | 'sources') {
  if (!allowed.value.includes(next === 'sources' ? 'connections' : next)) return
  createApi.value = undefined
  failedWindow.value = undefined
  docsFocus.value = undefined
  showDatabases.value = next === 'sources'
  page.value = next === 'sources' ? 'connections' : next
}
function showFailures(window: LogWindow) { failedWindow.value = window; page.value = 'logs' }
function startApi(options: { tutorial?: boolean } = {}) {
  // 创建接口 at the tour's first step opens the tour's form.
  if (tour.running && tour.step === 1) {
    options = { tutorial: true }
    void setStep(2)
  }
  createApi.value = options
  page.value = 'apis'
}

// ---- the Hello tour: the page each step lives on ----
onTourStep(async step => {
  if (step <= 1) return navigate('overview')
  if (step < AGENT_STEP) {
    if (tour.formOpen) return
    createApi.value = { tutorial: true, apiId: tour.apiId }
    failedWindow.value = undefined
    pageKey.value++
    page.value = 'apis'
    return
  }
  const api = tour.published ?? (tour.apiId ? await request<{ path: string; method: string }>(`/admin/apis/${tour.apiId}`, { silent: true }).catch(() => undefined) : undefined)
  createApi.value = undefined
  docsFocus.value = api ? { path: api.path, method: api.method } : undefined
  pageKey.value++
  page.value = 'docs'
})
const tourLabel = computed(() => tourStarted() ? '继续指引' : '新手指引')
const tourProgress = computed(() => !tourStarted() ? '' : tour.step >= AGENT_STEP ? 'Agent' : `${Math.max(tour.step, 1)}/${HELLO_STEPS.length}`)
const tourTip = computed(() => tourStarted() ? `继续指引 · ${stepTitle(tour.step)}` : '新手指引')
function openTourMenu() { tour.center = 'menu' }
// The note beside the entry (after pausing or completing) fades on its own.
// It is placed beside the entry, outside the sidebar, which would clip it; on a phone there is no entry to point at.
const tourEntry = ref<HTMLElement>()
const noteAt = ref<{ left: string; top: string }>()
let noteTimer = 0
watch(() => tour.note, note => {
  clearTimeout(noteTimer)
  const rect = tourEntry.value?.getBoundingClientRect()
  const edge = tourEntry.value?.closest('.sidebar')?.getBoundingClientRect().right ?? 0
  noteAt.value = rect?.width ? { left: `${edge + 12}px`, top: `${rect.top}px` } : undefined
  if (note) noteTimer = window.setTimeout(() => { tour.note = '' }, 5000)
})
function userCommand(command: string) {
  if (command === 'password') password.open = true
  else if (command === 'tour') openTourMenu()
  else if (command === 'exports' || command === 'tenant-exports') navigate(command)
  else signOut()
}
const login = reactive({ username: '', password: '', busy: false })
const password = reactive({ open: false, current: '', next: '', confirm: '', busy: false })

const TENANT_KEY = 'databridge.tenant'
/** Opens the tenant from the address (?tenant=), else the one used last, else the first one. */
function signedIn(account: Account) {
  session.account = account
  const wanted = new URLSearchParams(window.location.search).get('tenant') ?? localStorage.getItem(TENANT_KEY)
  selectTenant(account.tenants.find(tenant => tenant.code === wanted) ?? account.tenants[0])
}
function selectTenant(tenant: TenantRef | undefined) {
  session.tenant = tenant
  if (tenant) localStorage.setItem(TENANT_KEY, tenant.code)
  // The address names the tenant, so a copied link or a reload opens the same one even if another tab switched.
  const url = new URL(window.location.href)
  if (tenant && (tenant.id !== DEFAULT_TENANT || session.account!.tenants.length > 1)) url.searchParams.set('tenant', tenant.code)
  else url.searchParams.delete('tenant')
  window.history.replaceState(null, '', url)
  createApi.value = undefined
  failedWindow.value = undefined
  if (!allowed.value.includes(page.value)) page.value = allowed.value[0] ?? 'overview'
  void loadTour()
}
/** From the tenant list: straight to that tenant's members. */
function openMembers(code: string) {
  selectTenant(session.account!.tenants.find(tenant => tenant.code === code))
  page.value = 'members'
}
/** After tenants or memberships change: the switcher lists what the account can open now. */
async function refreshAccount() {
  const account = await request<Account>('/auth/session')
  session.account = account
  const current = account.tenants.find(tenant => tenant.code === session.tenant?.code)
  if (current) {
    session.tenant = current
    if (!allowed.value.includes(page.value)) page.value = allowed.value[0] ?? 'overview'
  } else selectTenant(account.tenants[0])
}

async function signIn() {
  login.busy = true
  try {
    signedIn(await request<Account>('/auth/login', { method: 'POST', body: { username: login.username, password: login.password } }))
    login.password = ''
  } finally {
    login.busy = false
  }
}

// Signing out, an expired session and a password change all end here.
function signedOut() {
  clearTestCredentials()
  session.account = undefined
  session.tenant = undefined
  Object.assign(tour, { tenant: '', running: false, center: null, published: null, note: '' })
}

async function signOut() {
  await request('/auth/logout', { method: 'POST' })
  signedOut()
}

async function changePassword() {
  if (password.next.length < 12) return ElMessage.error('新密码至少 12 位')
  if (password.next !== password.confirm) return ElMessage.error('两次输入的新密码不一致')
  password.busy = true
  try {
    await request('/admin/password', { method: 'POST', body: { currentPassword: password.current, newPassword: password.next } })
    Object.assign(password, { open: false, current: '', next: '', confirm: '' })
    signedOut()
    ElMessage.success('密码已修改，请重新登录')
  } finally {
    password.busy = false
  }
}

onMounted(async () => {
  window.addEventListener('auth-expired', signedOut)
  try {
    const account = await request<Account | { username: null }>('/auth/session', { silent: true })
    if (account.username) signedIn(account as Account)
    else clearTestCredentials() // the session ended while the page was closed
  } finally {
    checking.value = false
  }
})
</script>

<template>
  <div v-if="!username && !checking" class="login-wrap">
    <el-card class="login-card">
      <template #header><div class="brand"><span class="brand-symbol"><UiIcon name="bridge" /></span><div>数桥 <small>DataBridge</small></div></div></template>
      <h1>欢迎回来</h1><p class="login-intro">统一连接数据与智能体服务</p><el-form @submit.prevent="signIn">
        <el-form-item><el-input v-model="login.username" aria-label="账号" placeholder="账号" autocomplete="username"><template #prefix><UiIcon name="user" /></template></el-input></el-form-item>
        <el-form-item><el-input v-model="login.password" aria-label="密码" type="password" show-password placeholder="密码" autocomplete="current-password"><template #prefix><UiIcon name="keys" /></template></el-input></el-form-item>
        <el-button type="primary" native-type="submit" :loading="login.busy" style="width: 100%">登录<UiIcon name="arrow" class="trailing-icon" /></el-button>
      </el-form>
    </el-card>
    <span class="login-caption">让数据与服务，轻松相连。</span>
  </div>

  <el-container v-else-if="username" class="layout">
    <el-aside width="200px" class="sidebar">
      <div class="sidebar-brand"><span class="brand-symbol"><UiIcon name="bridge" /></span><div>数桥 <small>DataBridge</small></div></div>
      <div v-if="session.account!.tenants.length > 1" class="tenant-switch">
        <el-select :model-value="session.tenant?.code" aria-label="租户" @update:model-value="selectTenant(session.account!.tenants.find(t => t.code === $event))">
          <el-option v-for="tenant in session.account!.tenants" :key="tenant.code" :value="tenant.code" :label="tenant.name">
            {{ tenant.name }}<span class="muted tenant-code">{{ tenant.code }}</span>
          </el-option>
        </el-select>
      </div>
      <el-menu :default-active="page" @select="navigate($event as Page)">
        <template v-if="session.tenant"><el-menu-item v-for="key in workspace" :key="key" :index="key"><UiIcon :name="icons[key]" />{{ pages[key] }}</el-menu-item></template>
        <div v-if="settings.length" class="menu-divider"></div>
        <el-menu-item v-for="key in settings" :key="key" :index="key"><UiIcon :name="icons[key]" />{{ pages[key] }}</el-menu-item>
        <div v-if="platform.length" class="menu-divider"></div>
        <el-menu-item v-for="key in platform" :key="key" :index="key"><UiIcon :name="icons[key]" />{{ pages[key] }}</el-menu-item>
      </el-menu>
      <div v-if="session.tenant" class="tour-entry-wrap">
        <el-tooltip :content="tourTip" placement="right" :disabled="!tourStarted()">
          <button ref="tourEntry" type="button" class="tour-entry" :class="{ started: tourStarted() }" @click="openTourMenu"><UiIcon name="folder" />{{ tourLabel }}<em v-if="tourProgress">{{ tourProgress }}</em></button>
        </el-tooltip>
        <Teleport to="body"><span v-if="tour.note && noteAt" class="tour-note-bubble" role="status" :style="noteAt">{{ tour.note }}</span></Teleport>
      </div>
      <div class="sidebar-footer">
        <UserMenu :username="username" :exports="session.account!.platformAdmin" :tenant-exports="session.tenant?.role === 'ADMIN'" placement="top-start" @command="userCommand" />
        <span>v2.10.0</span>
      </div>
    </el-aside>
    <el-container>
      <el-header class="topbar">
        <el-select v-if="session.account!.tenants.length > 1" class="mobile-nav" :model-value="session.tenant?.code" aria-label="租户" @update:model-value="selectTenant(session.account!.tenants.find(t => t.code === $event))"><el-option v-for="tenant in session.account!.tenants" :key="tenant.code" :value="tenant.code" :label="tenant.name" /></el-select>
        <el-select class="mobile-nav" :model-value="page" aria-label="导航" @update:model-value="navigate($event as Page)"><el-option v-for="key in allowed.filter(key => key !== 'exports' && key !== 'tenant-exports')" :key="key" :value="key" :label="pages[key]" /></el-select>
        <UserMenu :username="username" :exports="session.account!.platformAdmin" :tenant-exports="session.tenant?.role === 'ADMIN'" :tour="!!session.tenant" placement="bottom-end" @command="userCommand" />
      </el-header>
      <el-main :key="session.tenant?.code">
        <el-alert v-if="session.tenant?.status === 'DISABLED'" class="tenant-alert" type="warning" show-icon :closable="false" title="该租户已停用：开放接口暂停服务，配置只能查看。" />
        <el-empty v-if="!allowed.length" description="你还没有加入任何租户，请联系平台管理员把你添加为成员。" />
        <Tenants v-else-if="page === 'tenants'" @changed="refreshAccount" @members="openMembers" />
        <Users v-else-if="page === 'users'" :username="username!" />
        <SqlSettings v-else-if="page === 'sql-settings'" />
        <AgentSettings v-else-if="page === 'agent-settings'" />
        <LogSettings v-else-if="page === 'log-settings'" />
        <Monitor v-else-if="page === 'monitor'" />
        <Backups v-else-if="page === 'backups'" />
        <Overview v-else-if="page === 'overview'" @navigate="navigate" @create="startApi" @failures="showFailures" />
        <Connections v-else-if="page === 'connections'" :databases="showDatabases" />
        <Directory v-else-if="page === 'directory'" />
        <AccessRuleSets v-else-if="page === 'access-rules'" />
        <Apis v-else-if="page === 'apis'" :key="`apis-${pageKey}`" :initial-create="createApi" />
        <ApiDocs v-else-if="page === 'docs'" :key="`docs-${pageKey}`" :focus="docsFocus" />
        <Rows v-else-if="page === 'rows'" />
        <Logs v-else-if="page === 'logs'" :failed-window="failedWindow" />
        <Exports v-else-if="page === 'exports'" />
        <Exports v-else-if="page === 'tenant-exports'" tenant />
        <Members v-else-if="page === 'members'" :username="username!" @changed="refreshAccount" />
        <Keys v-else />
      </el-main>
    </el-container>
  </el-container>

  <TourCenter v-if="username && session.tenant" @navigate="navigate" />

  <el-dialog v-model="password.open" title="修改密码" width="440px" :close-on-click-modal="!password.busy">
    <el-form label-width="96px" @submit.prevent="changePassword">
      <el-form-item label="当前密码"><el-input v-model="password.current" type="password" show-password autocomplete="current-password" /></el-form-item>
      <el-form-item label="新密码"><el-input v-model="password.next" type="password" show-password autocomplete="new-password" placeholder="至少 12 位" /></el-form-item>
      <el-form-item label="确认新密码"><el-input v-model="password.confirm" type="password" show-password autocomplete="new-password" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button :disabled="password.busy" @click="password.open = false">取消</el-button>
      <el-button type="primary" :loading="password.busy" @click="changePassword">保存</el-button>
    </template>
  </el-dialog>
</template>
