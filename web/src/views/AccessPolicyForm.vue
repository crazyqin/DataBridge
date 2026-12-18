<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { request, type AccessPolicy, type AccessRuleSet, type ExternalAuthConfig } from '../api'
import { copyRules as copyOf } from '../rule-sets.ts'
import AccessRulesEditor from './AccessRulesEditor.vue'
const policy = defineModel<AccessPolicy>({ required: true })
// ruleSets: the tenant's shared rule sets, for a policy that may use one instead of rules of its own (an API's); left
// out where a policy has only its own rules.
const props = defineProps<{ bindings?: ExternalAuthConfig['bindings']; fixedBinding?: string; required?: boolean; readonly?: boolean; ruleSets?: AccessRuleSet[] }>()
// refresh asks for the rule sets to be loaded again (they changed elsewhere); only the list is reloaded, never the form.
const emit = defineEmits<{ ruleSetCreated: [set: AccessRuleSet]; refresh: [] }>()
watch(() => props.fixedBinding, value => { if (value !== undefined) policy.value.staffBinding = value }, { immediate: true })
watch(() => props.required, value => { if (value) policy.value.enabled = true }, { immediate: true })
const shared = computed(() => policy.value.ruleSetId != null)
const selected = computed(() => props.ruleSets?.find(set => set.id === policy.value.ruleSetId))
// The rules of the chosen set as shown, so that what is shown is not the list's own objects.
const selectedRules = computed(() => selected.value ? JSON.parse(JSON.stringify({ allow: selected.value.allow, deny: selected.value.deny })) : { allow: [], deny: [] })
// The API's own rules stay in the form while a set is chosen, for switching back before saving; the server keeps only the set.
// A set is preselected only when there is just one: who may call is not to be decided by list order.
function useShared(value: boolean) {
  policy.value.ruleSetId = value ? props.ruleSets?.length === 1 ? props.ruleSets[0].id : 0 : null
}
const copying = ref(false)
/**
 * The set's rules become the API's own, as the set is now (not as the page last loaded it) and as a copy of their
 * own. What the set is called is kept before the form stops naming it; the form changes only once the copy is in hand.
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
  Object.assign(policy.value, { ...copyOf(latest), ruleSetId: null })
  if (latest.version !== version) emit('refresh')
  ElMessage.success(`已复制规则集「${latest.name}」第 ${latest.version} 版的规则${latest.version !== version ? `（页面显示的是第 ${version} 版，已按最新版复制）` : ''}，保存接口后生效；之后修改只影响当前接口`)
}
/** A preview found the shown set changed or gone: the list is loaded again, and the user told what the preview used. */
function stale(current: { id: number; name: string; version: number } | null) {
  const shown = selected.value
  emit('refresh')
  if (!current) ElMessage.error(`规则集「${shown?.name ?? ''}」已被删除，请重新选择授权规则`)
  else ElMessage.warning(`规则集「${current.name}」已被修改为第 ${current.version} 版（页面显示的是第 ${shown?.version} 版），已刷新显示的规则，预览结果按第 ${current.version} 版判断`)
}
async function saveAsSet() {
  const { value: name } = await ElMessageBox.prompt('其他接口可以直接选择这个规则集；以后修改规则集，所有使用它的接口一起生效。', '保存为授权规则集',
    { inputPlaceholder: '规则集名称，如「运营部全员」', inputValidator: value => !!value?.trim() || '请填写规则集名称', confirmButtonText: '保存并使用', cancelButtonText: '取消' })
  const set = await request<AccessRuleSet>('/admin/access-rule-sets', { method: 'POST', body: { name: name.trim(), allow: policy.value.allow, deny: policy.value.deny } })
  emit('ruleSetCreated', set)
  policy.value.ruleSetId = set.id
  ElMessage.success(`已保存规则集「${set.name}」，当前接口改为使用它`)
}
</script>

<template>
  <div class="access-policy">
    <el-form-item label="开启人员授权"><el-switch v-model="policy.enabled" :disabled="required" /><span class="field-help">{{ required ? '此类接口必须开启人员授权，只有命中允许规则的人员可以调用' : policy.enabled ? '按调用人工号匹配人员目录，未命中允许规则时拒绝调用' : '未开启：身份验证通过即可调用' }}</span></el-form-item>
    <template v-if="policy.enabled">
      <el-form-item v-if="ruleSets" label="授权规则">
        <el-radio-group :model-value="shared" @update:model-value="useShared(!!$event)">
          <el-radio-button :value="false">接口自定义规则</el-radio-button>
          <el-radio-button :value="true">使用授权规则集</el-radio-button>
        </el-radio-group>
        <span class="field-help">{{ shared ? '多个接口共用一套规则，在「授权规则」页面统一维护，修改后所有使用它的接口立即生效' : '规则只属于当前接口' }}</span>
      </el-form-item>
      <template v-if="shared">
        <el-form-item label="授权规则集" required data-check="rule-set">
          <el-select :model-value="policy.ruleSetId || undefined" filterable placeholder="选择授权规则集" @update:model-value="policy.ruleSetId = $event">
            <el-option v-for="set in ruleSets" :key="set.id" :value="set.id" :label="set.name"><span>{{ set.name }}</span><span class="muted option-note">允许 {{ set.allow.length }} 条{{ set.deny.length ? ` · 拒绝 ${set.deny.length} 条` : '' }} · {{ set.apis.length }} 个接口使用</span></el-option>
          </el-select>
          <div v-if="!ruleSets?.length" class="field-help">还没有授权规则集：可以在「授权规则」页面新建，或选「接口自定义规则」填写后点「保存为规则集」。</div>
          <div v-else-if="selected" class="field-help">{{ selected.description || '规则集中的规则如下，这里只能查看' }}{{ selected.apis.length ? ` · ${selected.apis.length} 个接口在用` : '' }}<el-button v-if="!readonly" link type="primary" class="inline-action" :loading="copying" @click="copyRules">复制为本接口自定义规则</el-button></div>
          <div v-else-if="policy.ruleSetId" class="field-help warning-text">原先选择的规则集已不存在，请重新选择</div>
        </el-form-item>
        <p class="muted">每组内所有条件同时满足，组间任一满足。同一条件多选为任一命中；拒绝规则优先。人员必须存在于当前目录。</p>
        <AccessRulesEditor v-if="selected" :key="selected.id" :model-value="selectedRules" :rule-set="{ id: selected.id, version: selected.version }" locked :readonly="readonly" @stale="stale" />
      </template>
      <template v-else>
        <p class="muted">每组内所有条件同时满足，组间任一满足。同一条件多选为任一命中；拒绝规则优先。人员必须存在于当前目录。</p>
        <AccessRulesEditor v-model="policy" :readonly="readonly" />
        <div v-if="ruleSets && !readonly && policy.allow.length" class="toolbar"><el-button @click="saveAsSet().catch(() => {})">保存为规则集，供其他接口使用</el-button></div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.access-policy :deep(.el-select) { width: 100%; }
.option-note { margin-left: 12px; font-size: 12px; }
.inline-action { margin-left: 8px; }
.warning-text { color: var(--el-color-warning); }
</style>
