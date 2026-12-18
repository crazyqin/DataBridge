<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { onMounted, ref } from 'vue'
import { confirm, formatTime, IMPACT_CHANGED, MODE_LABELS, request, RequestError, session, VERSION_CHANGED, type AccessRule, type AccessRuleSet, type RuleSetVersion } from '../api'
import { missingLines } from '../rule-sets.ts'
import AccessRulesEditor from './AccessRulesEditor.vue'
import RuleDiff from './RuleDiff.vue'
import RuleList from './RuleList.vue'
import RuleSetHistory from './RuleSetHistory.vue'
import RuleSetImpact from './RuleSetImpact.vue'

interface Draft { id?: number; version?: number; name: string; description: string; allow: AccessRule[]; deny: AccessRule[]; apis: AccessRuleSet['apis'] }
/** A change waiting for its confirmation: the set as just read, and what saving does with the impact confirmed. */
interface Pending {
  set: AccessRuleSet; action: string; reconfirm: boolean; run: (set: AccessRuleSet) => Promise<void>
  restoring?: { version: RuleSetVersion; missing: string[] }
}
const sets = ref<AccessRuleSet[]>([])
const loading = ref(false)
const saving = ref(false)
const draft = ref<Draft>()
const pending = ref<Pending>()
const impactOpen = ref(false)
const history = ref<{ ruleSetId?: number }>()
const historyOpen = ref(false)
const historyView = ref<{ reload: () => Promise<void> }>()
// A set that self-service SQL APIs use decides who may run SQL: the server leaves it to tenant administrators.
const locked = (set: { apis: AccessRuleSet['apis'] }) => session.tenant?.role !== 'ADMIN' && set.apis.some(api => api.mode === 'SQL')
const canRestore = (id: number) => { const set = sets.value.find(item => item.id === id); return !!set && !locked(set) }

async function load() {
  loading.value = true
  try { sets.value = await request<AccessRuleSet[]>('/admin/access-rule-sets') } finally { loading.value = false }
}
onMounted(load)

function open(set?: AccessRuleSet) {
  draft.value = set ? JSON.parse(JSON.stringify({ id: set.id, version: set.version, name: set.name, description: set.description, allow: set.allow, deny: set.deny, apis: set.apis }))
    : { name: '', description: '', allow: [], deny: [], apis: [] }
}
function openHistory(ruleSetId?: number) { history.value = { ruleSetId }; historyOpen.value = true }

/**
 * Runs a change of an existing set. The set is read again first: a set in use is changed only after its affected APIs,
 * as they are now, are confirmed (always for a restore); if they or the set change before the server has saved it,
 * the latest is shown for confirming again.
 */
async function change(id: number, expected: number | null, action: string, run: (set: AccessRuleSet) => Promise<void>,
                      restoring?: (set: AccessRuleSet) => Promise<Pending['restoring']>, reconfirm = false) {
  const latest = await request<AccessRuleSet>(`/admin/access-rule-sets/${id}`)
  if (expected !== null && latest.version !== expected) {
    ElMessage.error(`规则集已被他人修改为第 ${latest.version} 版（你编辑的是第 ${expected} 版），请关闭后重新编辑，避免覆盖他人的修改`)
    await load()
    return
  }
  const wrapped = async (set: AccessRuleSet) => {
    try { await run(set) } catch (error) {
      if (!(error instanceof RequestError) || (error.code !== IMPACT_CHANGED && error.code !== VERSION_CHANGED)) throw error
      if (error.code === VERSION_CHANGED && expected !== null) { ElMessage.error(error.message); impactOpen.value = false; await load(); return }
      await change(id, expected, action, run, restoring, true)
    }
  }
  const extra = restoring ? await restoring(latest) : undefined
  if (!latest.apis.length && !extra) return wrapped(latest)
  pending.value = { set: latest, action, reconfirm, run: wrapped, restoring: extra }
  impactOpen.value = true
}
async function confirmed() {
  saving.value = true
  // Failures were shown where they happened; the dialog stays for another try.
  try { await pending.value!.run(pending.value!.set) } catch { /* shown */ } finally { saving.value = false }
}

async function save() {
  const value = draft.value!
  if (!value.name.trim()) return ElMessage.warning('请填写规则集名称')
  if (!value.allow.length) return ElMessage.warning('请至少添加一条允许规则')
  const empty = [...value.allow, ...value.deny].findIndex(rule => !Object.values(rule).some(values => values.length))
  if (empty >= 0) return ElMessage.warning('有规则还没有填写条件')
  const body = { name: value.name.trim(), description: value.description, allow: value.allow, deny: value.deny }
  saving.value = true
  try {
    if (!value.id) {
      await request('/admin/access-rule-sets', { method: 'POST', body })
      ElMessage.success('规则集已创建')
      draft.value = undefined
      return await load()
    }
    await change(value.id, value.version!, '保存修改', async set => {
      const saved = await request<AccessRuleSet>(`/admin/access-rule-sets/${set.id}`, { method: 'PUT', silent: true, body: { ...body, version: set.version, impact: set.impact } })
        .catch(error => { if (!(error instanceof RequestError && (error.code === IMPACT_CHANGED || error.code === VERSION_CHANGED))) ElMessage.error((error as Error).message); throw error })
      impactOpen.value = false
      draft.value = undefined
      ElMessage.success(saved.apis.length ? `已保存为第 ${saved.version} 版，${saved.apis.length} 个接口的下一次调用起按新规则授权` : `已保存为第 ${saved.version} 版`)
      await load()
    })
  } catch { /* shown by request */ } finally { saving.value = false }
}

/** Restoring a version: always confirmed, with how the rules change and what the directory no longer has. */
async function restore(version: RuleSetVersion) {
  await change(version.ruleSetId, null, `恢复第 ${version.version} 版`, async set => {
    const saved = await request<AccessRuleSet>(`/admin/access-rule-sets/${set.id}/restore`, { method: 'POST', silent: true,
      body: { fromVersion: version.version, version: set.version, impact: set.impact } })
      .catch(error => { if (!(error instanceof RequestError && (error.code === IMPACT_CHANGED || error.code === VERSION_CHANGED))) ElMessage.error((error as Error).message); throw error })
    impactOpen.value = false
    ElMessage.success(`已将第 ${version.version} 版的规则恢复为第 ${saved.version} 版${saved.apis.length ? `，${saved.apis.length} 个接口的下一次调用起按恢复后的规则授权` : ''}`)
    await Promise.all([load(), historyView.value?.reload()])
  }, async () => ({ version, missing: missingLines(await request('/admin/access-rule-sets/compatibility', { method: 'POST', body: { allow: version.allow, deny: version.deny } })) }))
    .catch(() => { /* shown by request */ })
}

async function remove(set: AccessRuleSet) {
  if (!await confirm(`删除规则集「${set.name}」？删除后仍可在「历史版本」中查看它的全部版本。`, '确认删除')) return
  await request(`/admin/access-rule-sets/${set.id}`, { method: 'DELETE' })
  await load()
}
</script>

<template>
  <div class="page-head">
    <div><h2>授权规则</h2><p>把常用的人员授权规则建成规则集，创建或修改接口时在「谁可以调用」中直接选择；修改规则集后，所有使用它的接口一起生效</p></div>
    <div class="head-actions"><el-button :disabled="loading" @click="openHistory()">历史版本</el-button><el-button type="primary" :disabled="loading" @click="open()">新建规则集</el-button></div>
  </div>
  <el-card v-loading="loading" shadow="never">
    <el-table :data="sets" empty-text="还没有授权规则集">
      <el-table-column label="名称" min-width="160"><template #default="{ row }"><strong>{{ row.name }}</strong><div v-if="row.description" class="muted">{{ row.description }}</div></template></el-table-column>
      <el-table-column label="规则" min-width="260"><template #default="{ row }"><RuleList :rules="row" /></template></el-table-column>
      <el-table-column label="使用接口" min-width="150">
        <template #default="{ row }">
          <el-popover v-if="row.apis.length" placement="top" :width="360" trigger="hover">
            <template #reference><el-button link type="primary">{{ row.apis.length }} 个接口</el-button></template>
            <div class="api-list"><div v-for="api in row.apis" :key="api.id">{{ api.name }} · {{ MODE_LABELS[api.mode as keyof typeof MODE_LABELS] }}{{ api.enabled ? '' : '（未启用）' }}</div></div>
          </el-popover>
          <span v-else class="muted">未使用</span>
        </template>
      </el-table-column>
      <el-table-column label="最近修改" min-width="170"><template #default="{ row }">{{ formatTime(row.updatedAt) }}<div class="muted">{{ row.updatedBy ?? '' }} · 第 {{ row.version }} 版</div></template></el-table-column>
      <el-table-column label="操作" width="170" fixed="right">
        <template #default="{ row }">
          <el-tooltip :disabled="!locked(row)" content="该规则集用于自助 SQL 接口，只有租户管理员可以修改">
            <span><el-button link type="primary" :disabled="loading || locked(row)" @click="open(row)">编辑</el-button></span>
          </el-tooltip>
          <el-button link type="primary" @click="openHistory(row.id)">历史</el-button>
          <el-button link type="danger" :disabled="loading || locked(row) || row.apis.length > 0" :title="row.apis.length ? '仍有接口使用，不能删除' : ''" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <el-dialog :model-value="!!draft" :title="draft?.id ? `编辑授权规则集（第 ${draft.version} 版）` : '新建授权规则集'" width="760px" :close-on-click-modal="false" :show-close="!saving" @close="draft = undefined">
    <el-form v-if="draft" label-position="top" @submit.prevent="save">
      <el-alert v-if="draft.apis.length" type="warning" :closable="false" class="usage-alert" :title="`${draft.apis.length} 个接口正在使用这个规则集，保存前会列出影响范围请你确认`" />
      <el-form-item label="名称" required><el-input v-model="draft.name" maxlength="100" placeholder="如 运营部全员、各区县支局长" /></el-form-item>
      <el-form-item label="说明"><el-input v-model="draft.description" maxlength="1000" placeholder="选填：适用于哪些接口、谁负责维护" /></el-form-item>
      <p class="muted">每组内所有条件同时满足，组间任一满足。同一条件多选为任一命中；拒绝规则优先。人员必须存在于当前目录。「预览权限」按这里尚未保存的规则判断。</p>
      <AccessRulesEditor v-model="draft" />
    </el-form>
    <template #footer><el-button :disabled="saving" @click="draft = undefined">取消</el-button><el-button type="primary" :loading="saving" @click="save">保存</el-button></template>
  </el-dialog>

  <RuleSetImpact v-if="pending" v-model="impactOpen" :set="pending.set" :action="pending.action" :busy="saving" :reconfirm="pending.reconfirm" @confirm="confirmed">
    <template v-if="pending.restoring">
      <el-alert v-if="pending.restoring.missing.length" type="warning" :closable="false" show-icon class="block" title="当前人员目录中已不存在以下条件，恢复后这些条件不会命中任何人：">
        <div v-for="line in pending.restoring.missing" :key="line">{{ line }}</div>
      </el-alert>
      <el-alert v-else type="success" :closable="false" class="block" title="历史规则中的人员、部门、用工方式和岗位在当前人员目录中都存在" />
      <p class="muted">恢复的是第 {{ pending.restoring.version.version }} 版的允许和拒绝规则，名称和说明保持当前；原有各版本都保留。规则变化（当前 → 恢复后）：</p>
      <RuleDiff :before="pending.set" :after="pending.restoring.version" />
    </template>
  </RuleSetImpact>

  <RuleSetHistory ref="historyView" v-model="historyOpen" :rule-set-id="history?.ruleSetId" :can-restore="canRestore" @restore="restore" />
</template>

<style scoped>
.head-actions { display: flex; gap: 8px; }
.api-list { max-height: 300px; overflow: auto; }
.api-list > div + div { margin-top: 8px; }
.usage-alert { margin-bottom: 16px; }
.block { margin-bottom: 12px; }
</style>
