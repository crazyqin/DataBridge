<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, defineAsyncComponent, h, nextTick, onMounted, ref, watch } from 'vue'
import { confirm, decidingRule, defaultAccessPolicy, type AccessRuleSet, STAFF_PARAM_PREFIX, type DirectoryParameters, defaultXingchen, formatTimeInZone, MODE_LABELS, pathPrefix, request, RequestError, session, display, viewOnlyNote, type Api, type ConnectionKind, type ConnectionSummary, type Datasource, type ExternalAuthTrace as AuthTrace, type Field, type SqlFailure, testCredentialKey } from '../api'
import XingchenForm from './XingchenForm.vue'
import FieldTable from './FieldTable.vue'
import ConnectionEditor from './ConnectionEditor.vue'
import ExternalAuthTrace from './ExternalAuthTrace.vue'
import TestRequestTrace from './TestRequestTrace.vue'
import type { RequestTrace } from '../request-trace'
import { syncTestParams } from '../test-params'
import { changeMode, type ModeSettings } from '../mode-settings.ts'
import { codeAfterPathChange, codeFromPath } from '../api-code.ts'
import { sqlParams } from '../sql-params'
// The SQL editor is a chunk of its own, fetched when an editor is first shown.
const SqlEditor = defineAsyncComponent({ loader: () => import('./SqlEditor.vue'), loadingComponent: { render: () => h('div', { class: 'sql-editor-loading' }) } })
import SyncHistoryDialog from './SyncHistoryDialog.vue'
import ResultView from './ResultView.vue'
import ProjectEditor from './ProjectEditor.vue'
import AccessPolicyForm from './AccessPolicyForm.vue'
import HelloTour from './HelloTour.vue'
import { rememberDraft, tour } from '../tour'
import { onlyPerson, testSignature } from '../tour-logic.ts'
import type { Project, AccessDecision } from '../api'
import { accessProblem as accessProblemOf, preferredStaffBinding, type Blocker } from '../access-check.ts'
const authorization = ref<AccessDecision>()

// tutorial: the form of the Hello product tour, which ends by showing how to call the API from an agent.
const props = defineProps<{ api: Api | null; initialProjectId?: number; tutorial?: boolean }>()
const emit = defineEmits<{ close: []; published: [api: Api, sample: string | null] }>()

// A tenant's paths start with its code; the default tenant's with /open/ only.
const prefix = pathPrefix()
const isAdmin = computed(() => session.tenant?.role === 'ADMIN')
const canEdit = (connection: ConnectionSummary) => isAdmin.value && connection.owned && (!connection.shared || !!session.account?.platformAdmin)
const connectionLabel = (connection: ConnectionSummary) => connection.owned ? connection.name : `${connection.name}（共享）`
const blank: Api = {
  accessPolicy: defaultAccessPolicy(),
  projectIds: props.initialProjectId ? [props.initialProjectId] : [],
  name: '', code: '', path: prefix, method: 'GET', auth: 'API_KEY', userAgents: [], mode: 'REALTIME', datasourceId: null,
  externalAuth: null, xingchen: null, authConnectionId: null, xingchenConnectionId: null,
  sql: '', params: [], fields: [], filters: [], keyFields: [], cron: '0 */30 * * * *',
  cronTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', allowEmpty: false,
  timeoutSeconds: 10, maxRows: 10000, enabled: false, coalesce: false,
}

// Deep copy through JSON: the prop is a reactive proxy, which structuredClone rejects.
const clone = (api: Api): Api => JSON.parse(JSON.stringify(api))
// A Xingchen API's staff number mapping is shown as the caller's; before 2.5.0 it was kept with the forwarding only.
const editable = (api: Api): Api => clone({ ...api, cronTimezone: api.cronTimezone || blank.cronTimezone, xingchen: api.xingchen ?? defaultXingchen(),
  accessPolicy: { ...api.accessPolicy, staffBinding: api.accessPolicy.staffBinding || (api.mode === 'XINGCHEN' && api.xingchen?.staffCodeBinding) || '' } })

const saved = ref<Api | null>(props.api)
const form = ref<Api>(editable({ ...blank, ...props.api }))
// The form as last loaded or saved, to tell whether there is anything to lose.
const pristine = ref(JSON.stringify(form.value))
const dirty = computed(() => JSON.stringify(form.value) !== pristine.value)
const pathRest = computed({
  get: () => form.value.path.startsWith(prefix) ? form.value.path.slice(prefix.length) : form.value.path.replace(/^\/open\/?/, ''),
  set: (value: string) => { form.value.path = prefix + value.replace(/^\/+/, '') },
})
// The code follows the path once the path is entered, not at each key: on its way it may pass one the user's own code matches.
const pathBefore = ref(form.value.path)
function pathEntered() {
  form.value.code = codeAfterPathChange(form.value.code, pathBefore.value, form.value.path, saved.value)
  pathBefore.value = form.value.path
}
// Left blank, the code is made by the server on saving, which can tell whether another API already has it.
const codeHint = computed(() => pathRest.value.trim() ? `留空自动生成：${codeFromPath(form.value.path)}` : '留空按接口路径自动生成')
const lists = ref(listsOf(form.value))
const sources = ref<Datasource[]>([])
const saving = ref(false)
const testing = ref(false)
const authTrace = ref<AuthTrace>()
const requestTrace = ref<RequestTrace>()
const testError = ref('')
const showHistory = ref(false)
const testParams = ref('{}')
const testCredential = ref('')
const connections = ref<ConnectionSummary[]>([])
const projects = ref<Project[]>([])
const ruleSets = ref<AccessRuleSet[]>([])
const loadRuleSets = () => request<AccessRuleSet[]>('/admin/access-rule-sets').then(items => { ruleSets.value = items })
const creatingProject = ref(false)
async function projectSaved(project: Project) {
  projects.value = await request<Project[]>('/admin/projects')
  form.value.projectIds = [...new Set([...form.value.projectIds, project.id])]
  creatingProject.value = false
}
const diagnostics = ref<string[]>([])
const connectionEditor = ref<{ id?: number; kind: ConnectionKind }>()
const authConnections = computed(() => connections.value.filter(item => item.kind === 'EXTERNAL_AUTH'))
const platforms = computed(() => connections.value.filter(item => item.kind === 'XINGCHEN'))
const selectedAuth = computed(() => authConnections.value.find(item => item.id === form.value.authConnectionId))
const selectedPlatform = computed(() => platforms.value.find(item => item.id === form.value.xingchenConnectionId))
const modeHints = { REALTIME: '执行预设 SQL，实时获取数据库最新数据', SNAPSHOT: '按计划同步数据，通过本地快照提供查询', MANUAL: '在线维护业务数据，无需连接数据库',
  XINGCHEN: '转发请求至星辰智能体，获取智能体响应', SQL: '由 Agent 自主编写只读 SQL，在数据库账号授权范围内查询数据' }
// Grouped by who the API serves: Skills for business users, or the few people doing data support.
const modeGroups = [
  { label: 'Skill 服务', description: '为 Skill 提供标准化的数据与智能体能力，供业务人员使用', modes: ['REALTIME', 'SNAPSHOT', 'MANUAL', 'XINGCHEN'] },
  { label: '数据支撑', description: '面向专业数据支撑人员，提供灵活的自助数据分析能力', modes: ['SQL'] },
] as const
async function loadConnections() {
  connections.value = await request<ConnectionSummary[]>('/admin/connections')
  if (!form.value.authConnectionId && authConnections.value.length === 1) form.value.authConnectionId = authConnections.value[0].id
  if (!form.value.xingchenConnectionId && platforms.value.length === 1) form.value.xingchenConnectionId = platforms.value[0].id
}
async function connectionSaved(connection: { id: number; kind: ConnectionKind }) {
  connectionEditor.value = undefined
  await loadConnections()
  if (connection.kind === 'EXTERNAL_AUTH') form.value.authConnectionId = connection.id
  else form.value.xingchenConnectionId = connection.id
}
// The caller's staff number mapping: kept while the identity service has it, else preselected only when it is clearly
// the staff number (see preferredStaffBinding), for the user to choose otherwise.
const staffBindings = computed(() => selectedAuth.value?.bindings.filter(binding => binding.type === 'string') ?? [])
watch(() => form.value.accessPolicy.staffBinding, value => { if (forwarding.value && form.value.xingchen) form.value.xingchen.staffCodeBinding = value })
// A saved API keeps what it has until another identity service is chosen.
watch(selectedAuth, connection => {
  const policy = form.value.accessPolicy
  if (!connection || saved.value?.id && saved.value.authConnectionId === connection.id) return
  if (!staffBindings.value.some(binding => binding.name === policy.staffBinding)) policy.staffBinding = preferredStaffBinding(connection.bindings)
}, { immediate: true })
const result = ref<{ elapsedMs: number; count?: number; rows?: unknown[]; response?: unknown; externalAuthTrace?: AuthTrace; authorization?: AccessDecision
  columns?: { name: string; type: string }[]; rowsJson?: string; truncated?: boolean; truncatedBy?: 'rows' | 'bytes' | null; queuedMs?: number }>()
const sqlFailure = ref<SqlFailure>()
const testSql = ref('SELECT current_user, now()')
const testMaxRows = ref<number>()

const sourced = computed(() => ['REALTIME', 'SNAPSHOT'].includes(form.value.mode))
const forwarding = computed(() => form.value.mode === 'XINGCHEN')
const parameterized = computed(() => form.value.mode === 'REALTIME' || forwarding.value)
// SQL APIs run the statement each call brings, as the data source's account.
const statements = computed(() => form.value.mode === 'SQL')

// Realtime parameters follow the SQL: names it uses are added (text, required) when the SQL box is left, and those
// added that way go again when the SQL stops using them. A parameter the user changed or added stays, marked unused.
const autoParams = new Set<string>()
const identityParams = computed(() => form.value.auth === 'EXTERNAL' ? selectedAuth.value?.bindings.map(binding => binding.name) ?? [] : [])
const sqlNames = computed(() => form.value.mode === 'REALTIME' ? sqlParams(form.value.sql ?? '') : [])
// The staff directory the tenant's access is decided by, and the fields of the caller's record realtime SQL can use
// (with external identity verification, whether or not staff authorization is on).
const directory = ref<DirectoryParameters>()
const staffParams = computed(() => form.value.mode === 'REALTIME' && form.value.auth === 'EXTERNAL' ? directory.value?.parameters ?? [] : [])
const usesDirectory = computed(() => sqlNames.value.some(name => name.startsWith(STAFF_PARAM_PREFIX) && !form.value.params.some(param => param.name === name)))
const directoryText = computed(() => {
  const info = directory.value?.directory
  if (!info) return ''
  const source = info.source === 'OWN' ? '本租户目录' : `「${info.name}」共享的目录`
  return !info.configured ? `${source}（尚未配置）` : !info.snapshotVersion ? `${source}（尚未同步）` : `${source} · ${info.count} 人 · 版本 ${info.snapshotVersion}`
})
let directoryLoaded = false
watch(() => form.value.auth === 'EXTERNAL', needed => {
  if (!needed || directoryLoaded) return
  directoryLoaded = true
  request<DirectoryParameters>('/admin/directory/parameters', { silent: true }).then(value => { directory.value = value }, () => { directoryLoaded = false })
}, { immediate: true })
const unusedParams = computed(() => form.value.mode === 'REALTIME' ? form.value.params.map(param => param.name).filter(name => name && !sqlNames.value.includes(name)) : [])
function syncParams() {
  if (form.value.mode !== 'REALTIME' || readOnly.value) return
  const used = sqlNames.value.filter(name => !identityParams.value.includes(name) && !name.startsWith('_auth_') && !name.startsWith(STAFF_PARAM_PREFIX))
  const untouched = (param: Field) => autoParams.has(param.name) && param.type === 'string' && param.required
  form.value.params = form.value.params.filter(param => used.includes(param.name) || !untouched(param))
  for (const name of used.filter(name => !form.value.params.some(param => param.name === name))) {
    form.value.params.push({ name, type: 'string', required: true })
    autoParams.add(name)
  }
}
const sqlEditor = ref<{ insert: (text: string) => void }>()
/** Puts :name at the cursor in the SQL editor. */
function insertParam(name: string) {
  sqlEditor.value?.insert(`:${name}`)
}

// The test credential is kept for this browser tab, per identity service, so testing one API after another does not
// ask for it again; it goes when the tab is closed.
const credentialKey = () => testCredentialKey(form.value.authConnectionId!)
watch(() => form.value.authConnectionId, () => { testCredential.value = sessionStorage.getItem(credentialKey()) ?? '' }, { immediate: true })
watch(testCredential, value => {
  if (!session.account || !session.tenant) return
  if (!form.value.authConnectionId) return
  if (value) sessionStorage.setItem(credentialKey(), value)
  else sessionStorage.removeItem(credentialKey())
})
// Members see APIs they do not own read-only (the server checks too). Only tenant administrators configure SQL APIs:
// members are not offered the data support group when they create an API.
const readOnly = computed(() => saved.value?.id !== undefined && saved.value.editable === false)
const visibleGroups = computed(() => modeGroups.filter(group => !(group.modes as readonly string[]).includes('SQL') || isAdmin.value || statements.value))
// The test parameters follow the declared parameters (added, removed, renamed), keeping the values entered. Input
// that is not a JSON object is left alone and flagged, for the user to fix.
const testParamsInvalid = ref(false)
function syncTestParamsNow(manual = false) {
  if (!parameterized.value) return
  const synced = syncTestParams(form.value.params, testParams.value)
  testParamsInvalid.value = synced === null
  if (synced === null) {
    if (manual) ElMessage.warning('测试参数不是有效的 JSON 对象，请先修正，当前内容已保留')
    return
  }
  testParams.value = synced
}
watch([() => form.value.params, parameterized], () => syncTestParamsNow(), { deep: true, immediate: true })
watch(testParams, () => { if (testParamsInvalid.value) testParamsInvalid.value = syncTestParams(form.value.params, testParams.value) === null })

/** Settings of the modes left in this form, for coming back to them. */
const leftModes: ModeSettings = new Map()

function listsOf(api: Api) {
  return { userAgents: api.userAgents.join('\n'), keyFields: api.keyFields.join(', '), filters: api.filters.join(', ') }
}

const split = (text: string, separator: RegExp) => text.split(separator).map(item => item.trim()).filter(Boolean)

function payload(): Api {
  const api = form.value
  return {
    ...api,
    code: api.code.trim(),
    externalAuth: null,
    accessPolicy: api.auth === 'EXTERNAL' ? api.accessPolicy : defaultAccessPolicy(false),
    authConnectionId: api.auth === 'EXTERNAL' ? api.authConnectionId : null,
    xingchenConnectionId: forwarding.value ? api.xingchenConnectionId : null,
    // Xingchen forwards the caller's staff number: the mapping chosen in 「谁可以调用」.
    xingchen: forwarding.value && api.xingchen ? { ...api.xingchen, staffCodeBinding: api.accessPolicy.staffBinding, baseUrl: '' } : null,
    userAgents: split(lists.value.userAgents, /\n/),
    keyFields: api.mode === 'SNAPSHOT' ? split(lists.value.keyFields, /[,，]/) : [],
    filters: parameterized.value || statements.value ? [] : split(lists.value.filters, /[,，]/),
    params: parameterized.value ? api.params : [],
    fields: parameterized.value || statements.value ? [] : api.fields,
    datasourceId: sourced.value || statements.value ? api.datasourceId : null,
    sql: sourced.value ? api.sql : null,
    searchPath: statements.value ? api.searchPath?.trim() || null : null,
  }
}

/** Asks before a save that drops or rewrites stored rows. */
async function confirmDataChanges(next: Api): Promise<boolean> {
  const before = saved.value
  if (!before?.id || ['REALTIME', 'XINGCHEN', 'SQL'].includes(before.mode)) return true
  if (before.mode !== next.mode) {
    return confirm(`切换数据模式会删除「${MODE_LABELS[before.mode]}」下已有的全部本地数据。`, '确认切换模式')
  }
  // Equal key values no longer mean the same record, so remarks and manual order cannot follow the rows.
  if (next.mode === 'SNAPSHOT' && before.keyFields.join('\n') !== next.keyFields.join('\n')
    && !await confirm('修改唯一键（包括组合键的顺序）后，下次同步成功时快照按新唯一键重建，已有记录的备注和手工排序不再沿用。同步成功之前，原快照、备注和排序保持不变。', '确认修改唯一键')) return false
  const changed = before.fields.filter(old => !next.fields.some(field => field.name === old.name && field.type === old.type))
  if (next.mode !== 'MANUAL' || !changed.length) return true
  return confirm(`字段 ${changed.map(field => field.name).join('、')} 被删除或改了类型，已有记录会随之转换，删除字段的值会丢失。`, '确认修改字段')
}

async function save() {
  if (saving.value) return
  syncParams()
  pathEntered() // Enter saves before the path is left
  let body: Api
  try { body = payload() } catch (error) { ElMessage.error((error as Error).message); return }
  if (!body.name.trim() || body.path === prefix || body.auth === 'EXTERNAL' && !body.authConnectionId || forwarding.value && !body.xingchenConnectionId) {
    window.scrollTo({ top: 0, behavior: 'smooth' })
    return ElMessage.warning('请填写接口名称、路径，并选择需要的连接')
  }
  // In the running tour, enabling needs a pass for exactly this configuration and an API only its author may call.
  if (props.tutorial && tour.running && body.enabled && !(tested.value && onlyPerson(body.accessPolicy))) {
    form.value.enabled = false
    return ElMessage.warning('请先用当前配置测试成功，并确认只允许本人调用，再启用')
  }
  if (!await confirmDataChanges(body)) return
  saving.value = true
  try {
    const id = saved.value?.id
    const api = await request<Api>(id ? `/admin/apis/${id}` : '/admin/apis', { method: id ? 'PUT' : 'POST', body })
    saved.value = api
    form.value = editable(api)
    pristine.value = JSON.stringify(form.value)
    lists.value = listsOf(api)
    leftModes.clear()
    ElMessage.success(api.enabled ? '已保存并启用' : '已保存为草稿')
    // A paused tour vouches for nothing: the API was then enabled without its checks.
    if (api.enabled && props.tutorial && tour.running) emit('published', api, sample.value)
    else if (api.enabled) emit('close')
    else if (props.tutorial) await rememberDraft(api.id!)
  } finally {
    saving.value = false
  }
}

async function reload() {
  await Promise.all([loadConnections(), loadRuleSets(), request<Project[]>('/admin/projects').then(items => { projects.value = items })])
  const api = await request<Api>(`/admin/apis/${saved.value!.id}`)
  saved.value = api
  form.value = editable(api)
  pristine.value = JSON.stringify(form.value)
  lists.value = listsOf(api)
  leftModes.clear()
  accessOpen.value = !accessComplete.value
}

/** Tests the form as it is now; parameters are sent verbatim so large numbers stay exact. */
/**
 * The one way a test starts, from the button or Ctrl+Enter in an SQL editor. A test already running blocks another:
 * the flag is set before anything is awaited, and cleared however the test ends.
 */
async function test() {
  if (testing.value || readOnly.value) return
  testing.value = true
  try {
    await runTest()
  } finally {
    testing.value = false
  }
}

async function runTest() {
  authorization.value = undefined
  result.value = undefined
  authTrace.value = undefined
  requestTrace.value = undefined
  testError.value = ''
  sqlFailure.value = undefined
  // A new test, even one stopped before it is sent, ends what the last one vouched for.
  testedConfig.value = ''
  const run = ++testRun
  syncParams()
  await nextTick() // the test parameter template follows the parameters
  const blocker = testBlocker()
  if (blocker) return reveal(blocker)
  let api: Api
  const params = statements.value ? JSON.stringify({ sql: testSql.value, ...(testMaxRows.value ? { maxRows: testMaxRows.value } : {}) })
    : parameterized.value ? testParams.value.trim() || '{}' : '{}'
  try {
    JSON.parse(params)
    api = payload()
  } catch (error) {
    testError.value = error instanceof Error ? error.message : '测试配置无效'
    return ElMessage.error((error as Error).message)
  }
  // A pass counts for what was sent, not for what the form holds when the answer arrives.
  const signature = testSignatureNow()
  try {
    result.value = await request('/admin/apis/test', {
      method: 'POST',
      rawBody: `{"api":${JSON.stringify(api)},"params":${params}}`,
      headers: api.auth === 'EXTERNAL' ? { 'X-DataBridge-Test-Credential': (selectedAuth.value?.inputPrefix ?? '') + testCredential.value } : undefined,
      onTrace: trace => { requestTrace.value = trace },
    })
    authTrace.value = result.value?.externalAuthTrace
    authorization.value = result.value?.authorization
    if (run === testRun) testedConfig.value = signature
  } catch (error) {
    if (error instanceof RequestError) {
      authorization.value = error.authorization; authTrace.value = error.externalAuthTrace; testError.value = error.message; sqlFailure.value = error.sqlFailure
      diagnostics.value = ['auth', 'request']
    }
    else ElMessage.error(error instanceof Error ? error.message : '测试请求失败')
  }
}

/** Enter in a field of the test section tests; it would otherwise submit the form, saving or even publishing it. */
function testOnEnter(event: KeyboardEvent) {
  const input = event.target as HTMLElement
  if (input.tagName !== 'INPUT' || event.isComposing) return
  event.preventDefault()
  input.blur() // takes over a number still being typed
  void nextTick(test)
}

// ---- who may call, and what a test needs ----

function accessProblem(): Blocker | null {
  return accessProblemOf(form.value, selectedAuth.value?.bindings, forwarding.value ? 'forwarding' : usesDirectory.value ? 'directory' : undefined)
}
const accessComplete = computed(() => accessProblem() === null)
// Open for a new API and while something is missing; an API that is ready opens with them folded away.
// (Decided once the identity services are loaded, see onMounted and reload.)
const accessOpen = ref(!props.api?.id)
const accessSummary = computed((): { text: string; tone: 'normal' | 'warning' | 'danger' } => {
  const api = form.value
  if (api.auth === 'API_KEY') return { text: 'API Key · 按密钥授权', tone: 'normal' }
  if (api.auth === 'PUBLIC') return { text: '公开访问 · 无需身份验证', tone: 'danger' }
  const parts = ['外部身份验证', selectedAuth.value ? connectionLabel(selectedAuth.value) : '未选择身份服务']
  const policy = api.accessPolicy
  if (!policy.enabled) parts.push('未开启人员授权')
  else if (policy.ruleSetId == null && !policy.allow.length) parts.push('尚未配置允许规则')
  else {
    const set = ruleSets.value.find(item => item.id === policy.ruleSetId)
    const own = [policy.allow.length && `允许 ${policy.allow.length} 条`, policy.deny.length && `拒绝 ${policy.deny.length} 条`].filter(part => part !== 0)
    if (policy.ruleSetId == null) parts.push('人员授权已开启', ...own)
    else parts.push('人员授权已开启', set ? `规则集「${set.name}」` : '规则集已不存在', ...(own.length ? [`自定义${own.join('、')}`] : []))
  }
  return { text: parts.join(' · '), tone: accessComplete.value ? 'normal' : 'warning' }
})

/** What a test still needs, checked before anything is sent; the server checks all of it again. */
function testBlocker(): Blocker | null {
  const api = form.value
  if ((sourced.value || statements.value) && !api.datasourceId) return { message: '请选择数据源', target: 'datasource' }
  if (sourced.value && !api.sql?.trim()) return { message: '请填写 SQL', target: 'sql' }
  if (forwarding.value && !api.xingchenConnectionId) return { message: '请选择星辰平台', target: 'platform' }
  const access = accessProblem()
  if (access) return access
  if (api.auth === 'EXTERNAL' && !testCredential.value.trim()) return { message: '请填写测试用的身份凭证', target: 'credential' }
  if (statements.value && !testSql.value.trim()) return { message: '请填写测试 SQL', target: 'test-sql' }
  if (parameterized.value && syncTestParams(api.params, testParams.value) === null) return { message: '测试参数不是有效的 JSON 对象', target: 'test-params' }
  return null
}
/** Says what is missing, opens its section and brings it into view, highlighted and focused. */
async function reveal(blocker: Blocker) {
  ElMessage.warning(blocker.message)
  if (blocker.access) accessOpen.value = true
  await nextTick()
  const target = document.querySelector<HTMLElement>(`[data-check="${blocker.target}"]`)
  if (!target) return
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  target.classList.remove('check-highlight')
  void target.offsetWidth // restarts the highlight
  target.classList.add('check-highlight')
  setTimeout(() => target.classList.remove('check-highlight'), 1800)
  target.querySelector<HTMLElement>('.cm-content, textarea, input:not([type="hidden"])')?.focus({ preventScroll: true })
}

// ---- the Hello tour ----

// A test counts for the tour only while the configuration, test parameters and credential it ran with are unchanged.
// The credential is tracked by a counter of its edits, never by its text.
const credentialVersion = ref(0)
watch(testCredential, () => { credentialVersion.value++ })
const testSignatureNow = () => testSignature(form.value, testParams.value, credentialVersion.value)
const testedConfig = ref('')
let testRun = 0
const tested = computed(() => !!testedConfig.value && testedConfig.value === testSignatureNow())
/** The first row of the last test, as the completion dialog shows it: hello 0001 · 2026-12-16. */
const sample = computed(() => {
  let rows: unknown
  try { rows = result.value?.rowsJson !== undefined ? JSON.parse(result.value.rowsJson) : result.value?.rows } catch { return null }
  const row = Array.isArray(rows) ? rows[0] : undefined
  return row && typeof row === 'object' ? Object.values(row).map(value => display(value)).join(' · ') : null
})
const helloTour = ref<{ later: () => Promise<void> }>()
// The tour judges its steps by the form, so it waits for the connections and data sources.
const loaded = ref(false)
// What the server needs before it keeps a draft.
const draftable = computed(() => !!form.value.name.trim() && form.value.path !== prefix && (form.value.auth !== 'EXTERNAL' || !!form.value.authConnectionId)
  && (!sourced.value || (!!form.value.datasourceId && !!form.value.sql?.trim())))
/** A draft keeps the tour's form for another browser; the tour asks before saving one. */
async function saveDraft(): Promise<Api | null> {
  form.value.enabled = false
  await save()
  return saved.value?.id && !dirty.value ? saved.value : null
}
function publish() {
  form.value.enabled = true
  void save()
}

onMounted(async () => {
  if (props.tutorial) window.scrollTo({ top: 0 })
  await Promise.all([loadConnections(), request<Datasource[]>('/admin/datasources').then(items => { sources.value = items }),
    request<Project[]>('/admin/projects').then(items => { projects.value = items }), loadRuleSets()])
  if (!props.api && authConnections.value.length === 1) form.value.auth = 'EXTERNAL'
  if (props.api?.id) accessOpen.value = !accessComplete.value
  loaded.value = true
})
</script>

<template>
  <div class="page-head">
    <h2>{{ saved?.id ? form.name || '编辑接口' : '创建接口' }}</h2>
    <div class="page-actions"><el-button v-if="tutorial && tour.running" @click="helloTour?.later()">退出指引</el-button><el-button v-if="saved?.id" text @click="reload">重新载入</el-button><el-button @click="emit('close')">返回列表</el-button></div>
  </div>
  <el-alert v-if="readOnly" :title="viewOnlyNote(saved!)" type="info" :closable="false" style="margin-bottom: 16px" />
  <el-form class="api-editor" label-position="top" :disabled="readOnly" @submit.prevent="save">
    <section class="editor-section" style="order: 1">
      <div class="section-heading"><h3>基本信息</h3></div>
      <div v-for="group in visibleGroups" :key="group.label" class="mode-group">
        <div class="mode-group-head"><strong>{{ group.label }}</strong><span>{{ group.description }}</span></div>
        <div class="mode-grid" :class="{ single: group.modes.length === 1 }">
          <button v-for="mode in group.modes" :key="mode" type="button" class="mode-card" :class="{ selected: form.mode === mode }" :aria-pressed="form.mode === mode" :disabled="readOnly" @click="changeMode(form, mode, leftModes)">
            <strong>{{ MODE_LABELS[mode] }}<el-tag v-if="mode === 'SQL'" size="small" type="info" class="mode-tag">仅管理员配置</el-tag></strong><span>{{ modeHints[mode] }}</span>
          </button>
        </div>
      </div>
      <div class="form-grid" style="margin-top: 24px" data-tour="basic">
        <el-form-item label="接口名称" required><el-input v-model="form.name" placeholder="如：通讯录查询" /></el-form-item>
        <el-form-item label="接口路径" required><el-input v-model="pathRest" placeholder="contacts" @focus="pathBefore = form.path" @blur="pathEntered"><template #prepend>{{ prefix }}</template></el-input><div class="field-help">{{ form.method }} 调用{{ statements || forwarding ? '' : '，可在「更多设置」中修改' }}</div></el-form-item>
      </div>
    </section>

    <section class="editor-section" style="order: 2">
      <button type="button" class="section-toggle" :aria-expanded="accessOpen" @click="accessOpen = !accessOpen">
        <h3>谁可以调用</h3>
        <span v-if="!accessOpen" class="access-summary" :class="`tone-${accessSummary.tone}`">{{ accessSummary.text }}</span>
        <span class="section-toggle-action">{{ accessOpen ? '收起' : '展开' }}</span>
      </button>
      <div v-show="accessOpen" class="section-body">
      <div data-tour="auth">
      <el-form-item>
        <el-radio-group v-model="form.auth"><el-radio value="EXTERNAL">外部身份验证</el-radio><el-radio value="API_KEY" :disabled="forwarding || statements">API Key</el-radio><el-radio value="PUBLIC" :disabled="forwarding || statements">公开访问</el-radio></el-radio-group>
      </el-form-item>
      <el-form-item v-if="form.auth === 'EXTERNAL'" label="身份服务" required data-check="auth-connection">
        <div class="connection-picker">
          <el-select v-model="form.authConnectionId" filterable placeholder="选择已配置的身份服务"><el-option v-for="connection in authConnections" :key="connection.id" :label="connectionLabel(connection)" :value="connection.id" /></el-select>
          <el-button v-if="isAdmin" @click="connectionEditor = { kind: 'EXTERNAL_AUTH' }">新建</el-button>
          <el-button v-if="selectedAuth && canEdit(selectedAuth)" text @click="connectionEditor = { kind: 'EXTERNAL_AUTH', id: selectedAuth.id }">编辑</el-button>
        </div>
        <div v-if="selectedAuth" class="field-help">调用者通过 {{ selectedAuth.inputHeader }} 提供凭证 · 可使用 {{ selectedAuth.bindings.length }} 个身份字段</div>
      </el-form-item>
      <el-form-item v-if="form.auth === 'EXTERNAL' && selectedAuth" label="调用人工号映射" :required="form.accessPolicy.enabled || forwarding || usesDirectory" data-check="staff-binding">
        <el-select v-model="form.accessPolicy.staffBinding" placeholder="选择身份服务返回的工号字段">
          <el-option v-for="binding in staffBindings" :key="binding.name" :value="binding.name" :label="`${binding.name} ← ${binding.path}`" />
        </el-select>
        <div class="field-help">按这个工号在人员目录中找到调用人，用于人员授权和 :_staff_ 参数{{ forwarding ? '，并加密转发给星辰' : '' }}</div>
      </el-form-item>
      <div v-if="form.auth === 'EXTERNAL' && directoryText" class="info-strip directory-strip"><span>人员目录：{{ directoryText }}</span></div>
      </div>
      <AccessPolicyForm v-if="form.auth === 'EXTERNAL'" data-tour="access" v-model="form.accessPolicy" :bindings="selectedAuth?.bindings" :required="statements" :readonly="readOnly" :rule-sets="ruleSets" @rule-set-created="loadRuleSets" @refresh="loadRuleSets" />
      <el-alert v-if="form.auth === 'API_KEY'" title="保存后在「调用密钥」中为 Key 授权此接口，调用方在 X-API-Key 请求头中携带 Key。" type="info" :closable="false" />
      <el-alert v-if="form.auth === 'PUBLIC'" title="启用后，任何能访问此地址的调用方都可以获取数据。" type="warning" :closable="false" />
      </div>
    </section>

    <section class="editor-section" style="order: 3">
      <div class="section-heading"><h3>{{ MODE_LABELS[form.mode] }}</h3></div>
      <el-form-item v-if="forwarding" label="星辰平台" required data-check="platform">
        <div class="connection-picker">
          <el-select v-model="form.xingchenConnectionId" filterable placeholder="选择已配置的星辰平台"><el-option v-for="connection in platforms" :key="connection.id" :label="connectionLabel(connection)" :value="connection.id" /></el-select>
          <el-button v-if="isAdmin" @click="connectionEditor = { kind: 'XINGCHEN' }">新建</el-button>
          <el-button v-if="selectedPlatform && canEdit(selectedPlatform)" text @click="connectionEditor = { kind: 'XINGCHEN', id: selectedPlatform.id }">编辑</el-button>
        </div>
      </el-form-item>
      <template v-if="sourced">
        <el-form-item label="数据源" required data-check="datasource" data-tour="datasource"><el-select v-model="form.datasourceId" placeholder="选择 PostgreSQL 数据源" style="width: 100%"><el-option v-for="source in sources" :key="source.id" :label="source.enabled ? source.name : `${source.name}（已停用）`" :value="source.id" /></el-select><div v-if="!sources.length" class="field-help">还没有数据源，请先在「连接 → 数据库」中添加。</div></el-form-item>
        <el-form-item label="SELECT SQL" required data-check="sql" data-tour="sql">
          <SqlEditor ref="sqlEditor" v-model="form.sql" :readonly="readOnly" :run-label="readOnly ? undefined : '执行测试'" :placeholder="form.mode === 'REALTIME' ? 'SELECT id, name FROM customer WHERE id = :id' : 'SELECT id, name FROM product ORDER BY id'" @blur="syncParams" @run="test" />
          <div v-if="form.mode === 'REALTIME' && !readOnly && (form.params.some(param => param.name) || identityParams.length || staffParams.length)" class="param-groups">
            <div v-if="form.params.some(param => param.name)" class="param-chips">
              <span class="muted">请求参数</span>
              <el-button v-for="param in form.params.filter(param => param.name)" :key="param.name" size="small" @click="insertParam(param.name)">:{{ param.name }}</el-button>
            </div>
            <div v-if="identityParams.length" class="param-chips">
              <span class="muted">身份验证参数</span>
              <el-tooltip v-for="name in identityParams" :key="name" content="由身份服务提供，调用方不能传入或覆盖" placement="top">
                <el-button size="small" type="primary" plain @click="insertParam(name)">:{{ name }}</el-button>
              </el-tooltip>
            </div>
            <div v-if="staffParams.length" class="param-chips">
              <span class="muted">人员目录参数</span>
              <el-tooltip v-for="param in staffParams" :key="param.name" placement="top"
                          :content="`${param.label} · 来自${directory?.directory.source === 'OWN' ? '本租户' : '共享的'}人员目录${param.column ? `「${param.column}」列` : ''} · 文本类型，空值为 NULL`">
                <el-button size="small" type="success" plain @click="insertParam(param.name)">{{ param.label }}&nbsp;<span class="chip-name">:{{ param.name }}</span></el-button>
              </el-tooltip>
            </div>
            <p v-if="staffParams.length" class="field-help">按工号匹配调用人，无需开启人员授权。权限字段可能为空（NULL），请写成 <code>WHERE area_id = :_staff_post_area_id::numeric</code>，不要用 <code>IS NULL OR</code> 放开全部数据。</p>
          </div>
        </el-form-item>
      </template>
      <template v-if="statements">
        <el-form-item label="数据源" required data-check="datasource"><el-select v-model="form.datasourceId" placeholder="选择 PostgreSQL 数据源" style="width: 100%"><el-option v-for="source in sources" :key="source.id" :label="source.username ? `${source.name}（${source.username}@${source.database}）` : source.name" :value="source.id" /></el-select>
          <div class="field-help">调用方能查询的表、视图和函数，完全由这个数据源的数据库账号权限决定。不同人群需要不同权限时，请分别建接口、绑定不同账号。</div></el-form-item>
        <el-form-item label="默认 search_path（可选）"><el-input v-model="form.searchPath" class="mono" placeholder="如 dw, public；留空使用账号默认值" /></el-form-item>
        <div class="identity-hint"><strong>调用方式</strong><p class="muted">POST JSON 请求体 <code>{"sql": "SELECT …", "maxRows": 200}</code>。只接受一条 SELECT、WITH、VALUES、TABLE、SHOW 或 EXPLAIN 语句，在只读事务中执行；每次调用使用独立的数据库连接。<code>maxRows</code> 默认 200，不能超过「最大行数」，超出时截断。SQL 出错时返回数据库的原始错误。</p></div>
      </template>
      <el-form-item v-if="parameterized" label="请求参数" data-tour="params"><FieldTable v-model="form.params" add-label="添加参数" :unused="unusedParams" /><div v-if="!forwarding" class="field-help">写完 SQL 后自动按 :参数名 添加（文本、必填），按需修改类型；也可以先在这里添加，再点上方按钮插入 SQL。</div></el-form-item>
      <XingchenForm v-if="forwarding && form.xingchen" v-model="form.xingchen" :params="form.params" :bindings="selectedAuth?.bindings ?? []" />
      <template v-if="!parameterized && !statements">
        <el-form-item :label="form.mode === 'MANUAL' ? '数据字段' : '需要类型转换的字段（可选）'"><FieldTable v-model="form.fields" /></el-form-item>
        <el-form-item label="允许按哪些字段过滤"><el-input v-model="lists.filters" placeholder="字段名用逗号分隔，留空不开放过滤" /></el-form-item>
      </template>
      <template v-if="form.mode === 'SNAPSHOT'">
        <el-form-item label="唯一键" required><el-input v-model="lists.keyFields" placeholder="如 id；组合键用逗号分隔" /></el-form-item>
        <div class="form-grid">
          <el-form-item label="同步 Cron" required><el-input v-model="form.cron" class="mono" placeholder="秒 分 时 日 月 周" /><div class="field-help">默认每 30 分钟同步一次</div></el-form-item>
          <el-form-item label="同步时区"><el-input v-model="form.cronTimezone" placeholder="Asia/Shanghai" /></el-form-item>
        </div>
        <el-form-item label="允许空结果覆盖快照"><el-switch v-model="form.allowEmpty" /></el-form-item>
        <div v-if="saved?.id" class="info-strip"><span>上次同步：{{ saved.syncAt ? formatTimeInZone(saved.syncAt, saved.cronTimezone!) : '尚未同步' }} · {{ saved.syncCount ?? 0 }} 行</span><el-button link type="primary" :disabled="false" @click="showHistory = true">同步详情</el-button></div>
        <el-alert v-if="saved?.syncError" :title="saved.syncError" type="error" :closable="false" />
      </template>
    </section>

    <section v-if="!readOnly && (sourced || forwarding || form.auth === 'EXTERNAL')" class="editor-section" style="order: 4" @keydown.enter="testOnEnter">
      <div class="section-heading"><h3>测试</h3><span>无需先保存{{ forwarding ? ' · 星辰测试使用 blocking 模式' : '' }}</span></div>
      <el-form-item v-if="form.auth === 'EXTERNAL'" label="身份凭证" data-check="credential" data-tour="credential"><el-input v-model="testCredential" type="password" clearable autocomplete="off" placeholder="输入身份凭证（不含前缀）" /></el-form-item>
      <template v-if="statements">
        <el-form-item label="测试 SQL" data-check="test-sql"><SqlEditor v-model="testSql" :height="140" run-label="执行" @run="test" /></el-form-item>
        <el-form-item label="maxRows（可选）"><el-input-number v-model="testMaxRows" :min="1" :max="form.maxRows" :placeholder="String(Math.min(200, form.maxRows))" /></el-form-item>
      </template>
      <el-form-item v-if="parameterized" label="测试参数（JSON）" data-check="test-params" data-tour="test-params">
        <el-input v-model="testParams" type="textarea" :autosize="{ minRows: 3, maxRows: 14 }" class="mono" placeholder="{}" />
        <div class="field-help"><span v-if="testParamsInvalid" class="warning-text">不是有效的 JSON 对象，请求参数变化时未能同步。</span><template v-else>随请求参数自动增删，已填写的值保留。</template><el-button link type="primary" @click="syncTestParamsNow(true)">同步测试参数</el-button></div>
      </el-form-item>
      <div class="toolbar" data-tour="test-run">
        <el-button type="primary" plain :loading="testing" @click="test">{{ forwarding ? '测试星辰转发' : sourced ? '执行 SQL 测试' : statements ? '执行 SQL' : '测试身份与权限' }}</el-button>
        <span v-if="result" class="result-status">{{ result.count === undefined ? '转发完成' : `返回 ${result.count} 行` }}{{ result.truncated ? result.truncatedBy === 'bytes' ? '（超过结果大小上限，已截断）' : '（达到 maxRows，已截断）' : '' }} · {{ result.elapsedMs }} ms{{ result.queuedMs ? ` · 排队 ${result.queuedMs} ms` : '' }}</span>
      </div>
      <el-alert v-if="authorization" :title="`${authorization.allowed ? '允许' : '拒绝'}：${authorization.reason} · ${decidingRule(authorization)} · 目录版本 ${authorization.directoryVersion}`" :type="authorization.allowed ? 'success' : 'warning'" :closable="false" />
      <el-alert v-if="testError" :title="testError" type="error" :closable="false" show-icon>
        <template v-if="sqlFailure"><div class="mono">{{ sqlFailure.sqlstate }}：{{ sqlFailure.message }}</div><div v-if="sqlFailure.detail">DETAIL：{{ sqlFailure.detail }}</div><div v-if="sqlFailure.hint">HINT：{{ sqlFailure.hint }}</div><div v-if="sqlFailure.position">位置：第 {{ sqlFailure.position }} 个字符</div></template>
      </el-alert>
      <ResultView v-if="result && (result.rowsJson !== undefined || result.rows)" data-tour="test-result" :rows-json="result.rowsJson ?? JSON.stringify(result.rows)" :columns="result.columns" />
      <pre v-else-if="result?.response !== undefined" class="result">{{ JSON.stringify(result.response, null, 2) }}</pre>
      <el-collapse v-if="authTrace || requestTrace" v-model="diagnostics">
        <el-collapse-item v-if="authTrace" title="身份服务诊断 · 请求、响应与成功条件" name="auth"><ExternalAuthTrace :trace="authTrace" /></el-collapse-item>
        <el-collapse-item v-if="requestTrace" title="测试请求详情 · 已脱敏" name="request"><TestRequestTrace :trace="requestTrace" :external-auth="form.auth === 'EXTERNAL'" /></el-collapse-item>
      </el-collapse>
    </section>

    <div v-if="form.mode === 'MANUAL'" class="info-strip" style="order: 6">保存后在「数据维护」中录入数据，再启用接口。</div>

    <el-collapse class="advanced-panel" style="order: 7"><el-collapse-item title="更多设置 · 调用方式、编码、项目、超时与 User-Agent" name="advanced">
      <el-form-item v-if="!statements && !forwarding" label="调用方式"><el-radio-group v-model="form.method"><el-radio-button value="GET">GET · 查询参数</el-radio-button><el-radio-button value="POST">POST · JSON 请求体</el-radio-button></el-radio-group></el-form-item>
      <div class="form-grid">
        <el-form-item label="接口编码（英文）"><el-input v-model="form.code" maxlength="100" :placeholder="codeHint" /><div class="field-help">留空则保存时按接口路径生成，重复时自动加序号，以后随路径更新；也可以自己填写：以字母开头，可含字母、数字和下划线。不影响调用地址。</div></el-form-item>
        <el-form-item label="所属项目">
          <div class="connection-picker">
            <el-select v-model="form.projectIds" multiple filterable clearable collapse-tags collapse-tags-tooltip :max-collapse-tags="3" placeholder="未归类">
              <el-option v-for="project in projects" :key="project.id" :value="project.id" :label="project.name" />
            </el-select>
            <el-button v-if="!readOnly" @click="creatingProject = true">新建项目</el-button>
          </div>
        </el-form-item>
        <el-form-item v-if="sourced || forwarding || statements" label="请求超时（秒）"><el-input-number v-model="form.timeoutSeconds" :min="1" :max="statements ? 300 : 120" /></el-form-item>
        <el-form-item v-if="!forwarding" label="最大行数"><el-input-number v-model="form.maxRows" :min="1" :max="statements ? 10000 : 1000000" /></el-form-item>
        <el-form-item v-if="form.mode === 'REALTIME'" label="合并相同的并发请求">
          <el-switch v-model="form.coalesce" />
          <div class="field-help">开启后，参数、调用人身份完全相同且正在执行的请求只查询一次数据库，其余请求等待同一结果；不缓存已完成的结果，每个请求仍各自验证身份、检查权限和记录日志。仅适用于结果只取决于参数和身份、没有副作用的查询。</div>
        </el-form-item>
      </div>
      <el-form-item label="允许的 User-Agent"><el-input v-model="lists.userAgents" type="textarea" :rows="2" placeholder="留空不限制；每行一条，末尾 * 表示前缀匹配" /></el-form-item>
    </el-collapse-item></el-collapse>

    <div v-if="!readOnly" class="editor-footer" style="order: 8" data-tour="save"><div><el-switch v-model="form.enabled" active-text="启用接口" /><span class="muted">{{ form.enabled ? '保存后立即可调用' : '保存为草稿，暂不对外提供服务' }}</span></div><el-button type="primary" native-type="submit" :loading="saving">{{ form.enabled ? '保存并启用' : '保存草稿' }}</el-button></div>
  </el-form>
  <ConnectionEditor v-if="connectionEditor" :key="`${connectionEditor.kind}-${connectionEditor.id}`" :id="connectionEditor.id" :kind="connectionEditor.kind" @close="connectionEditor = undefined" @saved="connectionSaved" />
  <SyncHistoryDialog v-if="showHistory && saved?.id" :api="saved" @close="showHistory = false" />
  <ProjectEditor v-if="creatingProject" @close="creatingProject = false" @saved="projectSaved" />
  <HelloTour v-if="tutorial && loaded" ref="helloTour" v-model:form="form" v-model:test-params="testParams" :prefix="prefix" :auth-connections="authConnections"
    :sources="sources" :access-ready="accessComplete" :tested="tested" :testing="testing" :test-error="testError" :sample="sample" :saving="saving"
    :dirty="dirty" :draftable="draftable" :save-draft="saveDraft" @test="test" @publish="publish" @open-access="accessOpen = true" />
</template>
