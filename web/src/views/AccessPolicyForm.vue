<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { request, type AccessPolicy, type AccessRuleSet, type ExternalAuthConfig } from '../api'
import { copyRules as copyOf } from '../rule-sets.ts'
import { useStaffNames } from '../staff-names.ts'
import AccessRulesEditor from './AccessRulesEditor.vue'
import RuleList from './RuleList.vue'
const policy = defineModel<AccessPolicy>({ required: true })
// ruleSets: the tenant's shared rule sets, for a policy that may use one besides rules of its own (an API's); left out
// where a policy has only its own rules.
const props = defineProps<{ bindings?: ExternalAuthConfig['bindings']; fixedBinding?: string; required?: boolean; readonly?: boolean; ruleSets?: AccessRuleSet[] }>()
// refresh asks for the rule sets to be loaded again (they changed elsewhere); only the list is reloaded, never the form.
const emit = defineEmits<{ ruleSetCreated: [set: AccessRuleSet]; refresh: [] }>()
watch(() => props.fixedBinding, value => { if (value !== undefined) policy.value.staffBinding = value }, { immediate: true })
watch(() => props.required, value => { if (value) policy.value.enabled = true }, { immediate: true })
const selected = computed(() => props.ruleSets?.find(set => set.id === policy.value.ruleSetId))
// Named also when the list does not have it, so that a preview reports it gone instead of leaving its rules out.
const used = computed(() => policy.value.ruleSetId ? { id: policy.value.ruleSetId, version: selected.value?.version ?? 0 } : undefined)
const { personLabel } = useStaffNames(() => selected.value ?? { allow: [], deny: [] })
const copying = ref(false)
/**
 * The set's rules become the API's own, before those it has, as the set is now (not as the page last loaded it) and as
 * a copy of their own. What the set is called is kept before the form stops naming it; the form changes only once the
 * copy is in hand.
 */
async function copyRules() {
  const set = selected.value
  if (!set) return
  const { id, name, version } = set
  copying.value = true
  let latest: AccessRuleSet
  try {
    latest = await request<AccessRuleSet>(`/admin/access-rule-sets/${id}`, { silent: true })
  } catch (error) {
    ElMessage.error(`无法读取规则集「${name}」的最新规则：${(error as Error).message}。当前编辑内容未改动`)
    emit('refresh')
    return
  } finally { copying.value = false }
  const copy = copyOf(latest)
  Object.assign(policy.value, { allow: [...copy.allow, ...policy.value.allow], deny: [...copy.deny, ...policy.value.deny], ruleSetId: null })
  if (latest.version !== version) emit('refresh')
  ElMessage.success(`已把规则集「${latest.name}」第 ${latest.version} 版的规则复制到自定义规则，不再引用规则集${latest.version !== version ? `（页面显示的是第 ${version} 版，已按最新版复制）` : ''}，保存接口后生效`)
}
/** A preview found the shown set changed or gone: the list is loaded again, and the user told what the preview used. */
function stale(current: { id: number; name: string; version: number } | null) {
  const shown = selected.value
  emit('refresh')
  if (!current) ElMessage.error(`引用的规则集${shown ? `「${shown.name}」` : ''}已被删除，请重新选择或清除`)
  else if (shown) ElMessage.warning(`规则集「${current.name}」已被修改为第 ${current.version} 版（页面显示的是第 ${shown.version} 版），已刷新显示的规则，预览结果按第 ${current.version} 版判断`)
}
/** The API's own rules move into a new set, which it then uses. */
async function saveAsSet() {
  const { value: name } = await ElMessageBox.prompt('其他接口可以直接引用这个规则集；以后修改规则集，所有引用它的接口一起生效。', '保存为授权规则集',
    { inputPlaceholder: '规则集名称，如「运营部全员」', inputValidator: value => !!value?.trim() || '请填写规则集名称', confirmButtonText: '保存并引用', cancelButtonText: '取消' })
  const set = await request<AccessRuleSet>('/admin/access-rule-sets', { method: 'POST', body: { name: name.trim(), allow: policy.value.allow, deny: policy.value.deny } })
  emit('ruleSetCreated', set)
  Object.assign(policy.value, { allow: [], deny: [], ruleSetId: set.id })
  ElMessage.success(`已保存规则集「${set.name}」，当前接口改为引用它，保存接口后生效`)
}
</script>

<template>
  <div class="access-policy">
    <el-form-item label="开启人员授权"><el-switch v-model="policy.enabled" :disabled="required" /><span class="field-help">{{ required ? '此类接口必须开启人员授权，只有命中允许规则的人员可以调用' : policy.enabled ? '按调用人工号匹配人员目录，未命中允许规则时拒绝调用' : `未开启：身份验证通过即可调用${policy.ruleSetId ? '。保存后不再引用规则集，自定义规则也会清除' : ''}` }}</span></el-form-item>
    <template v-if="policy.enabled">
      <p class="muted">每组内所有条件同时满足，组间任一满足。同一条件多选为任一命中；拒绝规则优先。人员必须存在于当前目录。{{ ruleSets ? '规则集和自定义规则可以只用一种，也可以同时使用：命中任一方的允许规则即可调用，命中任一方的拒绝规则即拒绝。' : '' }}</p>
      <template v-if="ruleSets">
        <el-form-item label="引用授权规则集（可选）">
          <el-select :model-value="policy.ruleSetId || undefined" filterable clearable placeholder="不引用，只用自定义规则" @update:model-value="policy.ruleSetId = $event || null">
            <el-option v-for="set in ruleSets" :key="set.id" :value="set.id" :label="set.name"><span>{{ set.name }}</span><span class="muted option-note">允许 {{ set.allow.length }} 条{{ set.deny.length ? ` · 拒绝 ${set.deny.length} 条` : '' }} · {{ set.apis.length }} 个接口使用</span></el-option>
          </el-select>
          <div v-if="selected" class="field-help">{{ selected.description ? `${selected.description} · ` : '' }}在「授权规则」页面统一维护，修改后所有引用它的接口立即生效{{ selected.apis.length ? ` · ${selected.apis.length} 个接口在用` : '' }}</div>
          <div v-else-if="policy.ruleSetId" class="field-help warning-text">原先引用的规则集已不存在，请重新选择或清除</div>
          <div v-else-if="!ruleSets.length" class="field-help">还没有授权规则集：可以在「授权规则」页面新建，或填写自定义规则后点「保存为规则集」。</div>
        </el-form-item>
        <div v-if="selected" class="set-rules">
          <RuleList :rules="selected" :person="personLabel" />
          <el-button v-if="!readonly" link type="primary" class="set-copy" :loading="copying" @click="copyRules">不再引用，复制到自定义规则中修改</el-button>
        </div>
        <h3 class="own-title">自定义规则<span class="muted">只属于当前接口{{ policy.ruleSetId ? '，与规则集同时生效' : '' }}</span></h3>
      </template>
      <AccessRulesEditor v-model="policy" :readonly="readonly" :rule-set="used" @stale="stale" />
      <div v-if="ruleSets && !readonly && !policy.ruleSetId && policy.allow.length" class="toolbar"><el-button @click="saveAsSet().catch(() => {})">保存为规则集，供其他接口使用</el-button></div>
    </template>
  </div>
</template>

<style scoped>
.access-policy :deep(.el-select) { width: 100%; }
.option-note { margin-left: 12px; font-size: 12px; }
.set-rules { border: 1px solid var(--el-border-color); border-radius: 8px; padding: 12px 16px; background: var(--el-fill-color-light); font-size: 14px; }
.set-copy { margin-top: 8px; }
.own-title { margin: 24px 0 0; }
.own-title .muted { margin-left: 8px; font-size: 13px; font-weight: normal; }
.warning-text { color: var(--el-color-warning); }
</style>
