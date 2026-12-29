<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { decidingRule, request, RequestError, type AccessRule, type AccessDecision, type AccessRules, type StaffMember } from '../api'
import { previewPolicy } from '../rule-sets.ts'
import { matchPasted, parsePasted, type StaffName } from '../staff-paste.ts'
// The allow and deny rules of an API's own policy or of a shared rule set. locked shows them without editing (a rule
// set chosen by an API); readonly also leaves out the preview.
// ruleSet: the shared set shown (with the version shown). Its preview is decided by the server from the set's rules as
// they are now, as a call would be; stale reports a newer version (or null: the set is gone) for the shown rules to be
// refreshed. Without it the preview checks the rules as drafted.
const rules = defineModel<AccessRules>({ required: true })
const props = defineProps<{ readonly?: boolean; locked?: boolean; ruleSet?: { id: number; version: number } }>()
const emit = defineEmits<{ stale: [current: { id: number; name: string; version: number } | null] }>()
const options = ref<{ departments: (string | null)[][]; employmentUnified: string[]; employmentLocal: string[]; posts: string[] }>({ departments: [], employmentUnified: [], employmentLocal: [], posts: [] })
const members = ref<StaffMember[]>([])
const searchBusy = ref(false)
const previewStaff = ref('')
const decision = ref<AccessDecision>()
const previewBusy = ref(false)
const fields = [{ key: 'employmentUnified', label: '用工方式 · 统一工号' }, { key: 'employmentLocal', label: '用工方式 · 本地' }, { key: 'posts', label: '岗位（任一命中）' }] as const
const groups = [{ key: 'allow', label: '允许规则' }, { key: 'deny', label: '拒绝规则（优先）' }] as const
const emptyRule = (): AccessRule => ({ staffNos: [], departments: [], employmentUnified: [], employmentLocal: [], posts: [] })
const editable = computed(() => !props.readonly && !props.locked)
// Undefined rather than false, so that a disabled form around the editor still disables it.
const disabled = computed(() => props.locked || undefined)
// A draft's preview is out of date once the draft changes; a shared set's stays, as it came from the server.
watch(rules, () => { if (!props.ruleSet) decision.value = undefined }, { deep: true })
watch(previewStaff, () => { decision.value = undefined })
let sequence = 0
async function search(query: string) {
  const current = ++sequence; searchBusy.value = true
  try { const result = await request<{ items: StaffMember[] }>(`/admin/directory/members?search=${encodeURIComponent(query)}`); if (current === sequence) members.value = result.items; result.items.forEach(person => names.set(person.staffNo, person.name)) }
  finally { if (current === sequence) searchBusy.value = false }
}
// The names of the people the rules list, null for a number the directory does not have; not only of those found by
// the last search, so that pasted and saved people are shown by name too.
const LOOKUP_LIMIT = 5000
const names = reactive(new Map<string, string | null>())
const lookup = (staffNos: string[], silent = false) => request<StaffName[]>('/admin/directory/members/lookup', { method: 'POST', body: { staffNos }, silent })
const unnamed = computed(() => [...new Set([...rules.value.allow, ...rules.value.deny].flatMap(rule => rule.staffNos))].filter(staffNo => !names.has(staffNo)))
watch(unnamed, async staffNos => {
  if (!staffNos.length) return
  const asked = staffNos.slice(0, LOOKUP_LIMIT)
  try {
    const found = new Map((await lookup(asked, true)).map(person => [person.staffNo, person.name]))
    asked.forEach(staffNo => names.set(staffNo, found.get(staffNo) ?? null))
  } catch {} // The numbers are shown without names.
}, { immediate: true })
function personLabel(staffNo: string) {
  const name = names.get(staffNo)
  return name ? `${name}（${staffNo}）` : name === null ? `${staffNo}（目录中已不存在）` : staffNo
}
/** A pasted list is added at once: those the directory has, by number; the rest is named instead of being dropped. */
async function paste(rule: AccessRule, event: ClipboardEvent) {
  const entries = parsePasted(event.clipboardData?.getData('text') ?? '')
  if (!entries) return
  event.preventDefault()
  const words = [...new Set(entries.flatMap(entry => entry.words))]
  if (words.length > LOOKUP_LIMIT) return ElMessage.warning('粘贴的内容过多，请分批粘贴')
  const people = await lookup(words)
  people.forEach(person => names.set(person.staffNo, person.name))
  const { staffNos, unknown, renamed } = matchPasted(entries, people)
  const added = staffNos.filter(staffNo => !rule.staffNos.includes(staffNo))
  if (added.length) rule.staffNos = [...rule.staffNos, ...added]
  const summary = [`已添加 ${added.length} 人`, staffNos.length > added.length && `${staffNos.length - added.length} 人原本已在列表中`].filter(Boolean).join('，')
  if (!unknown.length && !renamed.length) return ElMessage.success(summary)
  const some = (items: string[]) => items.slice(0, 50).join('、') + (items.length > 50 ? ` 等 ${items.length} 项` : '')
  void ElMessageBox.alert(h('div', [
    h('p', `${summary}。`),
    unknown.length ? h('p', `未添加，人员目录中没有对应的工号：${some(unknown)}`) : null,
    renamed.length ? h('p', `已按工号添加，但姓名与目录不同，请核对：${some(renamed.map(item => `${item.text} 在目录中是「${item.name}」`))}`) : null,
  ]), '请核对粘贴的人员', { type: 'warning', confirmButtonText: '知道了', customStyle: { maxWidth: 'min(560px, calc(100vw - 32px))' } }).catch(() => {})
}
type DepartmentNode = { value: string; label: string; children: DepartmentNode[] }
const tree = computed(() => {
  const nodes = new Map<string, DepartmentNode>(), roots: DepartmentNode[] = []
  for (const path of [...options.value.departments].sort((a, b) => a.length - b.length)) {
    const key = JSON.stringify(path), node = { value: key, label: path.filter(Boolean).join(' / '), children: [] }
    nodes.set(key, node)
    let parent = path.slice(0, -1)
    while (parent.length && !parent.at(-1)) parent = parent.slice(0, -1)
    const ancestor = nodes.get(JSON.stringify(parent))
    if (ancestor) ancestor.children.push(node); else roots.push(node)
  }
  return roots
})
function setDepartments(rule: AccessRule, values: string[]) {
  rule.departments = values.map(value => rule.departments.find(scope => JSON.stringify(scope.path) === value) ?? { path: JSON.parse(value), descendants: true })
}
async function preview() {
  previewBusy.value = true
  const shown = props.ruleSet
  try {
    const result = await request<AccessDecision>('/admin/access/preview', { method: 'POST',
      body: { policy: previewPolicy(shown?.id, rules.value), staffNo: previewStaff.value }, silent: !!shown })
    decision.value = result
    if (shown && result.ruleSet && result.ruleSet.version !== shown.version) emit('stale', result.ruleSet)
  } catch (error) {
    if (shown && error instanceof RequestError && error.code === 40401) emit('stale', null)
    else if (shown && error instanceof Error) ElMessage.error(error.message)
  } finally { previewBusy.value = false }
}
onMounted(async () => { await Promise.all([request<typeof options.value>('/admin/directory/options').then(value => { options.value = value }), search('')]) })
</script>

<template>
  <div class="access-rules">
    <section v-for="group in groups" :key="group.key" class="policy-group" :data-check="`${group.key}-rules`">
      <div class="section-heading"><h3>{{ group.label }}</h3><el-button v-if="editable" @click="rules[group.key].push(emptyRule())">添加规则</el-button></div>
      <p v-if="!rules[group.key].length" class="muted">{{ group.key === 'allow' ? '尚无允许规则，开启授权后所有人均无法调用。' : '未配置拒绝规则。' }}</p>
      <div v-for="(rule, index) in rules[group.key]" :key="index" class="policy-rule">
        <div class="section-heading"><strong>规则 {{ index + 1 }}</strong><el-button v-if="editable" type="danger" text @click="rules[group.key].splice(index, 1)">删除规则</el-button></div>
        <el-form-item label="指定人员" @paste="paste(rule, $event)"><el-select v-model="rule.staffNos" :disabled="disabled" multiple filterable remote :remote-method="search" :loading="searchBusy" placeholder="搜索工号或姓名，可粘贴多人，如 张三(1001),李四(1002)；留空不限人员"><template #label="{ value }">{{ personLabel(value) }}</template><el-option v-for="person in members" :key="person.staffNo" :value="person.staffNo" :label="`${person.name}（${person.staffNo}）`" /></el-select></el-form-item>
        <el-form-item label="部门"><el-tree-select :model-value="rule.departments.map(scope => JSON.stringify(scope.path))" :disabled="disabled" :data="tree" multiple filterable check-strictly show-checkbox placeholder="选择部门；留空不限部门" @update:model-value="setDepartments(rule, $event)" /></el-form-item>
        <div v-for="scope in rule.departments" :key="JSON.stringify(scope.path)" class="department-scope"><span>{{ scope.path.filter(Boolean).join(' / ') }}</span><el-checkbox v-model="scope.descendants" :disabled="disabled">包含下级</el-checkbox><el-tag v-if="!options.departments.some(path => JSON.stringify(path) === JSON.stringify(scope.path))" type="warning">目录中已不存在</el-tag></div>
        <el-form-item v-for="field in fields" :key="field.key" :label="field.label"><el-select v-model="rule[field.key]" :disabled="disabled" multiple filterable placeholder="请选择；留空不限"><el-option v-for="value in [...new Set([...options[field.key], ...rule[field.key]])]" :key="value" :value="value" :label="options[field.key].includes(value) ? value : `${value}（目录中已不存在）`" /></el-select></el-form-item>
      </div>
    </section>
    <div v-if="!readonly" class="toolbar"><el-select v-model="previewStaff" aria-label="选择人员预览权限" filterable remote :remote-method="search" :loading="searchBusy" placeholder="选择人员预览权限"><el-option v-for="person in members" :key="person.staffNo" :value="person.staffNo" :label="`${person.name}（${person.staffNo}）`" /></el-select><el-button :disabled="!previewStaff" :loading="previewBusy" @click="preview">预览权限</el-button></div>
    <el-alert v-if="decision" :type="decision.allowed ? 'success' : 'warning'" :title="`${decision.allowed ? '允许' : '拒绝'}：${decision.reason} · ${decidingRule(decision)} · 目录版本 ${decision.directoryVersion}`" :closable="false" />
  </div>
</template>

<style scoped>
.policy-group { margin: 20px 0; }
.policy-rule { border: 1px solid var(--el-border-color); border-radius: 8px; padding: 16px; margin: 12px 0; }
.access-rules :deep(.el-select), .access-rules :deep(.el-tree-select) { width: 100%; }
.department-scope { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin: 0 0 12px; }
.toolbar :deep(.el-select) { max-width: 360px; }
</style>
