<script setup lang="ts">
import { ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirm, request, type Api, type ConnectionSummary, type Datasource, type StaffMember } from '../api'
import TourSpotlight from '../components/TourSpotlight.vue'
import { pauseTour, rememberDraft, setStep, tour } from '../tour'
import { freeHello, HELLO_STEPS, helloSql, onlyPerson } from '../tour-logic.ts'
import { preferredStaffBinding } from '../access-check.ts'

/**
 * Steps 2 to 8 of the Hello tour, on the API form itself: one field or section at a time is lit, the user fills it in
 * (or lets the card do it), and a step can be left only when the form shows it is done. Nothing here is saved without
 * the user asking: enabling is their click, and pausing offers to keep the form as a draft.
 */
const form = defineModel<Api>('form', { required: true })
const testParams = defineModel<string>('testParams', { required: true })
const props = defineProps<{
  prefix: string; authConnections: ConnectionSummary[]; sources: Datasource[]; accessReady: boolean
  tested: boolean; testing: boolean; testError: string; sample: string | null; saving: boolean; dirty: boolean; draftable: boolean
  saveDraft: () => Promise<Api | null>
}>()
const emit = defineEmits<{ test: []; publish: []; 'open-access': [] }>()

const usable = computed(() => props.authConnections.filter(item => item.bindings.some(binding => binding.type === 'string')))
const identity = computed(() => usable.value.find(item => item.id === form.value.authConnectionId))
// The caller's staff number mapping chosen in the form, else the one that is clearly the staff number.
const binding = computed(() => {
  const strings = identity.value?.bindings.filter(item => item.type === 'string') ?? []
  return strings.find(item => item.name === form.value.accessPolicy.staffBinding)?.name || preferredStaffBinding(strings) || '_auth_staff_code'
})
const enabledSources = computed(() => props.sources.filter(source => source.enabled))
const person = computed(() => onlyPerson(form.value.accessPolicy))

// ---- step 4: who "me" is, picked from the staff directory; the login name is not assumed to be a staff number ----
const me = ref('')
const people = ref<StaffMember[]>([])
const searching = ref(false)
let sequence = 0
async function search(query: string) {
  const current = ++sequence
  searching.value = true
  try {
    const result = await request<{ items: StaffMember[] }>(`/admin/directory/members?search=${encodeURIComponent(query)}`, { silent: true })
    if (current === sequence) people.value = result.items
  } catch { if (current === sequence) people.value = [] } finally { if (current === sequence) searching.value = false }
}
const chosen = computed(() => people.value.find(item => item.staffNo === me.value))
const describe = (member: StaffMember) => [member.name, member.staffNo, member.department.filter(Boolean).join(' / ')].filter(Boolean).join(' · ')

// ---- filling in for the user; what they typed themselves is replaced only when they agree ----
async function overwrite(what: string, current: string, next: string) {
  return !current.trim() || current.trim() === next.trim() || confirm(`${what}已经填写了内容，要替换成示例吗？`, '替换为示例')
}
async function fillName() {
  const existing = await request<Api[]>('/admin/apis')
  const hello = freeHello(existing.filter(api => api.id !== form.value.id), props.prefix)
  const typed = `${form.value.name}${form.value.path === props.prefix ? '' : form.value.path}`
  if (!await overwrite('接口名称或路径', typed, `${hello.name}${hello.path}`)) return
  Object.assign(form.value, { name: hello.name, path: hello.path, code: hello.code })
}
function useIdentity() {
  form.value.auth = 'EXTERNAL'
  form.value.authConnectionId = usable.value[0]?.id ?? null
  if (!form.value.accessPolicy.staffBinding) form.value.accessPolicy.staffBinding = preferredStaffBinding(usable.value[0]?.bindings ?? [])
}
function confirmMe() {
  const policy = form.value.accessPolicy
  policy.enabled = true
  policy.staffBinding = binding.value
  policy.allow = [{ staffNos: [me.value], departments: [], employmentUnified: [], employmentLocal: [], posts: [] }]
}
function useSource() { form.value.datasourceId = enabledSources.value[0]?.id ?? null }
async function fillSql() {
  const sql = helloSql(binding.value)
  if (!await overwrite('SQL', form.value.sql ?? '', sql)) return
  form.value.sql = sql
  form.value.params = [...form.value.params.filter(param => param.name !== 'start_date'), { name: 'start_date', type: 'date', required: true }]
}
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
/** Today's date as start_date, keeping a date the user entered and anything else in the test parameters. */
function fillDate() {
  let params: Record<string, unknown> = {}
  try { params = JSON.parse(testParams.value || '{}') } catch {}
  if (typeof params !== 'object' || params === null || Array.isArray(params)) params = {}
  if (typeof params.start_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(params.start_date)) {
    testParams.value = JSON.stringify({ ...params, start_date: today() }, null, 2)
  }
}

interface Step { title: string; text: string; targets: string[]; done: boolean; action?: string; disabled?: boolean; run?: () => unknown }
const steps = computed((): Step[] => {
  const api = form.value
  const source = props.sources.find(item => item.id === api.datasourceId)
  return [
    { title: HELLO_STEPS[1], targets: ['basic'], done: !!api.name.trim() && api.path !== props.prefix,
      text: '名称方便你在列表中查找，路径供 Agent 调用。先用示例名称和路径。', action: '填入示例', run: fillName },
    { title: HELLO_STEPS[2], targets: ['auth'], done: api.auth === 'EXTERNAL' && !!identity.value
        && !!identity.value.bindings.some(item => item.name === api.accessPolicy.staffBinding && item.type === 'string'),
      text: `${usable.value.length > 1 ? '选择身份服务' : `选择${usable.value[0]?.name ?? ''}身份服务`}，并确认「调用人工号映射」。调用时，数桥按这个工号识别调用者。`,
      action: usable.value.length === 1 ? `使用 ${usable.value[0].name}` : '请选择身份服务', disabled: usable.value.length !== 1, run: useIdentity },
    { title: HELLO_STEPS[3], targets: ['access'], done: api.auth === 'EXTERNAL' && props.accessReady && !!person.value,
      text: '按工号查找自己，核对姓名后加入允许规则。其他人将无法调用这个接口。', action: '确认所选人员', disabled: !me.value, run: confirmMe },
    { title: HELLO_STEPS[4], targets: ['datasource'], done: !!source?.enabled,
      text: source && !source.enabled ? '所选数据源已停用，请换一个已启用的 PostgreSQL 数据源。'
        : '选择一个可用的 PostgreSQL 数据源。这个示例只返回问候语和日期，不读取业务表。',
      action: enabledSources.value.length === 1 ? `使用 ${enabledSources.value[0].name}` : '请选择数据源', disabled: enabledSources.value.length !== 1, run: useSource },
    { title: HELLO_STEPS[5], targets: ['sql', 'params'],
      done: !!api.sql?.includes(`:${binding.value}`) && api.params.some(param => param.name === 'start_date' && param.type === 'date' && param.required),
      text: `工号由身份服务提供（\`:${binding.value}\`），日期由 Agent 传入（\`:start_date\`，日期类型、必填）。点击「帮我填」自动生成 SQL 和日期参数。`,
      action: '帮我填', run: fillSql },
    { title: HELLO_STEPS[6], targets: ['credential', 'test-params', 'test-run'], done: props.tested,
      text: '填入自己的身份凭证，确认日期后执行测试。测试成功后，你会看到自己的工号和传入的日期。凭证不会随指引进度保存。',
      action: '执行 SQL 测试', run: () => emit('test') },
    { title: HELLO_STEPS[7], targets: ['test-result', 'save'], done: false,
      text: !props.tested ? '测试之后配置有改动，请回到上一步重新测试，再启用。'
        : !person.value ? '人员授权已不是只允许本人，请回到第 4 步重新设置。'
        : '测试通过，返回了你的工号和日期。确认只允许本人调用，再决定是否启用。',
      action: '启用并保存', disabled: !props.tested || !person.value, run: () => emit('publish') },
  ]
})

// tour.step counts from 1 (the overview's step); this page has steps 2 to 8.
const index = computed(() => Math.min(Math.max(tour.step, 2), 8))
const step = computed(() => steps.value[index.value - 2])
const showing = computed(() => tour.running && tour.step >= 2 && tour.step <= 8)
/** Moves within the form, saved as the place to come back to. */
function move(to: number) { void setStep(to) }
function primary() {
  if (step.value.done && index.value < 8) return move(index.value + 1)
  void step.value.run?.()
}

// Coming back (another browser, a draft, a reload, or continuing on this page after a pause) starts at the first step
// the form does not satisfy yet, so nothing changed meanwhile is taken as done.
function settle() {
  const first = steps.value.findIndex(item => !item.done) + 2
  if (tour.step < 2 || tour.step > first) move(first)
}
onMounted(() => {
  tour.formOpen = true
  settle()
  if (person.value) me.value = person.value
})
watch(() => tour.running, running => { if (running) settle() })
onBeforeUnmount(() => { tour.formOpen = false })

watch(index, value => {
  if (value === 3 || value === 4) emit('open-access')
  if (value === 4 && !people.value.length) void search(me.value)
  if (value === 7) fillDate()
}, { immediate: true })
// A passing test moves on by itself, to show its result beside the enable button.
watch(() => props.tested, value => { if (value && index.value === 7 && showing.value) move(8) })

/**
 * Pausing keeps the form open as it is, and offers to keep it as a draft for another browser or device. A draft needs
 * the data source and SQL; before that, the user is told the form stays on this page only.
 */
async function later() {
  if (props.dirty && !props.draftable) {
    try {
      await ElMessageBox.confirm('当前内容还不完整（需要先选好数据源并填写 SQL），暂时不能保存为草稿。暂停后表单仍留在这个页面，离开页面后内容不会保留。',
        '稍后继续', { confirmButtonText: '暂停指引', cancelButtonText: '继续指引', type: 'info' })
    } catch { return }
  } else if (props.dirty) {
    try {
      await ElMessageBox.confirm('当前填写的内容还没有保存。保存为草稿后，可以在其他浏览器或设备上继续；不保存的话，离开这个页面后内容不会保留。身份凭证不会保存。',
        '稍后继续', { confirmButtonText: '保存草稿', cancelButtonText: '不保存', distinguishCancelAndClose: true, type: 'info' })
      const api = await props.saveDraft()
      if (!api?.id) return
      await rememberDraft(api.id)
    } catch (action) {
      if (action !== 'cancel') return // closed the question, or the draft could not be saved: stay in the tour
    }
  }
  await pauseTour()
}
defineExpose({ later })
</script>

<template>
  <TourSpotlight v-if="showing" :targets="step.targets" :title="step.title" :text="step.text" :index="index" :total="8" gutter
    :primary="step.done && index < 8 ? '下一步' : step.action" :primary-disabled="!(step.done && index < 8) && step.disabled"
    :primary-loading="(index === 7 && testing) || (index === 8 && saving)" :back="index > 2"
    @primary="primary" @back="move(index - 1)" @later="later" @close="later">
    <div v-if="index === 4" class="tour-extra">
      <el-select v-model="me" filterable remote :remote-method="search" :loading="searching" placeholder="搜索你的工号或姓名" aria-label="选择你自己" style="width: 100%">
        <el-option v-for="item in people" :key="item.staffNo" :value="item.staffNo" :label="`${item.name}（${item.staffNo}）`" />
      </el-select>
      <p v-if="chosen" class="tour-note">请核对：{{ describe(chosen) }}</p>
      <p v-else-if="person" class="tour-note ok">已设置：只允许工号 {{ person }} 调用</p>
    </div>
    <p v-if="index === 7 && testError" class="tour-note error">测试失败：{{ testError }}。修正后再执行一次。</p>
    <p v-if="index === 8 && sample" class="tour-note ok">返回：{{ sample }}</p>
  </TourSpotlight>
</template>

<style scoped>
.tour-extra { margin: -2px 0 4px; }
.tour-note { margin: 8px 0 0; font-size: 12px; line-height: 1.7; color: var(--secondary); overflow-wrap: anywhere; }
.tour-note.ok { color: #2f8a55; }
.tour-note.error { color: #b0505d; }
</style>
