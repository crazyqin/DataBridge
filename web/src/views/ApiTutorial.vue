<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { request, type Api, type ConnectionSummary, type Datasource, type StaffMember } from '../api'
import type { Blocker } from '../access-check.ts'
import UiIcon from '../components/UiIcon.vue'

/**
 * The first-API tutorial at the top of the API form: a realtime API named Hello that only its author may call. Each
 * step is done when the form says so, can be filled in for the user, and none of them is enforced.
 */
const form = defineModel<Api>('form', { required: true })
const testParams = defineModel<string>('testParams', { required: true })
const props = defineProps<{
  prefix: string; authConnections: ConnectionSummary[]; sources: Datasource[]
  accessProblem: Blocker | null; tested: boolean; saving: boolean
}>()
const emit = defineEmits<{ focus: [target: string, access?: boolean]; publish: []; close: [] }>()

const identity = computed(() => props.authConnections.find(item => item.id === form.value.authConnectionId))
const strings = computed(() => identity.value?.bindings.filter(binding => binding.type === 'string') ?? [])
// The staff number the identity service vouches for: the one access is decided by, so the SQL greets the same person.
const binding = computed(() => form.value.accessPolicy.staffBinding || strings.value[0]?.name || '_auth_staff_code')
const sql = computed(() => `SELECT 'hello ' || :${binding.value} AS greeting, :start_date AS start_date`)

// Who "only me" is: picked from the staff directory, as the access rules are.
const me = ref('')
const people = ref<StaffMember[]>([])
const searching = ref(false)
let sequence = 0
async function search(query: string) {
  const current = ++sequence
  searching.value = true
  try {
    const result = await request<{ items: StaffMember[] }>(`/admin/directory/members?search=${encodeURIComponent(query)}`)
    if (current === sequence) people.value = result.items
  } finally { if (current === sequence) searching.value = false }
}

const onlyMe = (api: Api) => api.accessPolicy.enabled && api.accessPolicy.allow.length === 1 && api.accessPolicy.allow[0].staffNos.length === 1
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)

interface Step { title: string; done: boolean; target: string; access?: boolean; hint: string; fill?: () => void; fillLabel?: string }
const steps = computed((): Step[] => {
  const api = form.value
  return [
    { title: '起名字', target: 'basic', done: !!api.name.trim() && api.path !== props.prefix,
      hint: '「接口名称」填 `Hello 示例`，「接口路径」填 `hello`。名称给人看，路径是调用地址的最后一段。模式保持「实时查询」：每次调用执行一条 SQL。',
      fill: () => { if (!api.name.trim()) api.name = 'Hello 示例'; if (api.path === props.prefix) api.path = `${props.prefix}hello` } },
    { title: '外部身份验证', target: 'auth-connection', access: true, done: api.auth === 'EXTERNAL' && !!api.authConnectionId,
      hint: `「谁可以调用」选「外部身份验证」，身份服务选 ${props.authConnections[0]?.name ?? '已配置的身份服务'}。调用时 Agent 带着使用者本人的凭证，数桥先请身份服务确认这个人是谁。`,
      fill: () => { api.auth = 'EXTERNAL'; api.authConnectionId ??= props.authConnections[0]?.id ?? null } },
    { title: '只允许自己', target: props.accessProblem?.target ?? 'allow-rules', access: true,
      done: api.auth === 'EXTERNAL' && !props.accessProblem && onlyMe(api),
      hint: '保持「开启人员授权」，在「允许规则」中添加一条规则，「指定人员」选你自己。这样别人即使有合法的凭证，调用也会被拒绝（403）。',
      fillLabel: me.value ? '帮我填' : '先选你自己',
      fill: me.value ? () => {
        api.accessPolicy.enabled = true
        if (!strings.value.some(item => item.name === api.accessPolicy.staffBinding)) api.accessPolicy.staffBinding = strings.value[0]?.name ?? ''
        api.accessPolicy.allow = [{ staffNos: [me.value], departments: [], employmentUnified: [], employmentLocal: [], posts: [] }]
      } : undefined },
    { title: '选数据源', target: 'datasource', done: !!api.datasourceId,
      hint: '「数据源」任选一个：这条 SQL 不读取任何表，只是借数据库算出结果。',
      fill: () => { api.datasourceId ??= props.sources[0]?.id ?? null } },
    { title: '写 SQL', target: 'sql', done: !!api.sql?.includes(`:${binding.value}`) && api.params.some(param => param.name === 'start_date' && param.type === 'date'),
      hint: `SQL 填 \`${sql.value}\`。\`:${binding.value}\` 是身份参数，由身份服务验证后填入调用者的工号，调用方无法伪造；\`:start_date\` 是调用方传入的参数，离开 SQL 输入框后会自动加到「请求参数」，把它的类型改成「日期」。注意 PostgreSQL 拼接文本用 \`||\`，不是 \`+\`。`,
      fill: () => {
        api.sql = sql.value
        api.params = [...api.params.filter(param => param.name !== 'start_date'), { name: 'start_date', type: 'date', required: true }]
      } },
    { title: '测试', target: 'test', done: props.tested,
      hint: '「身份凭证」填你自己的凭证（就是 Agent 环境变量里的那个），测试参数中 start_date 填一个日期，点「执行 SQL 测试」。应该返回 `greeting` = `hello 你的工号`。',
      fillLabel: '填入测试日期',
      fill: () => { testParams.value = JSON.stringify({ start_date: today() }, null, 2) } },
    { title: '启用', target: 'save', done: false,
      hint: '测试通过后，打开「启用接口」并保存，接口就可以调用了。随后会给出在 Agent 中调用它的提示词。' },
  ]
})

const current = ref(0)
// Follows the first unfinished step as the form is filled in; clicking a step looks at it instead.
watch(() => steps.value.findIndex(step => !step.done), index => { current.value = index }, { immediate: true })
function open(index: number) {
  current.value = index
  emit('focus', steps.value[index].target, steps.value[index].access)
}
function fill() {
  const step = steps.value[current.value]
  step.fill?.()
  emit('focus', step.target, step.access)
}
</script>

<template>
  <section class="editor-section api-guide" style="order: 0">
    <div class="section-heading"><h3>跟着做：第一个接口「Hello」</h3><el-button text size="small" @click="emit('close')">关闭引导</el-button></div>
    <ol class="guide-steps">
      <li v-for="(step, index) in steps" :key="step.title">
        <button type="button" :class="{ done: step.done, current: index === current }" :aria-current="index === current ? 'step' : undefined" @click="open(index)">
          <span class="guide-dot"><UiIcon v-if="step.done" name="check" /><template v-else>{{ index + 1 }}</template></span>{{ step.title }}
        </button>
      </li>
    </ol>
    <div class="guide-hint">
      <span><template v-for="(part, index) in steps[current].hint.split('`')" :key="index"><code v-if="index % 2">{{ part }}</code><template v-else>{{ part }}</template></template></span>
      <div class="guide-hint-actions">
        <el-select v-if="steps[current].title === '只允许自己'" v-model="me" filterable remote :remote-method="search" :loading="searching" placeholder="搜索你的工号或姓名" aria-label="选择你自己" size="small" style="width: 200px" @visible-change="$event && !people.length && search('')">
          <el-option v-for="person in people" :key="person.staffNo" :value="person.staffNo" :label="`${person.name}（${person.staffNo}）`" />
        </el-select>
        <el-button v-if="steps[current].title === '启用'" type="primary" size="small" :loading="saving" @click="emit('publish')">启用并保存</el-button>
        <el-button v-else type="primary" plain size="small" :disabled="!steps[current].fill" @click="fill">{{ steps[current].fillLabel ?? '帮我填' }}</el-button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.guide-hint-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.guide-hint code { background: var(--soft); color: var(--accent); padding: 1px 6px; border-radius: 4px; overflow-wrap: anywhere; }
</style>
