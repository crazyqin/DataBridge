<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { onMounted, ref } from 'vue'
import { confirm, formatTime, MODE_LABELS, request, session, type AccessRule, type AccessRuleSet } from '../api'
import AccessRulesEditor from './AccessRulesEditor.vue'

interface Draft { id?: number; version?: number; name: string; description: string; allow: AccessRule[]; deny: AccessRule[]; apis: AccessRuleSet['apis'] }
const sets = ref<AccessRuleSet[]>([])
const loading = ref(false)
const saving = ref(false)
const draft = ref<Draft>()
// A set that self-service SQL APIs use decides who may run SQL: the server leaves it to tenant administrators.
const locked = (set: { apis: AccessRuleSet['apis'] }) => session.tenant?.role !== 'ADMIN' && set.apis.some(api => api.mode === 'SQL')

/** One rule in a line, such as 部门 甲公司 / 运营部（含下级）· 岗位 营业员. */
function describe(rule: AccessRule) {
  const parts = [
    rule.staffNos.length && `人员 ${rule.staffNos.join('、')}`,
    rule.departments.length && `部门 ${rule.departments.map(scope => scope.path.filter(Boolean).join(' / ') + (scope.descendants ? '（含下级）' : '')).join('、')}`,
    rule.employmentUnified.length && `用工方式（统一）${rule.employmentUnified.join('、')}`,
    rule.employmentLocal.length && `用工方式（本地）${rule.employmentLocal.join('、')}`,
    rule.posts.length && `岗位 ${rule.posts.join('、')}`,
  ]
  return parts.filter(Boolean).join(' · ')
}

async function load() {
  loading.value = true
  try { sets.value = await request<AccessRuleSet[]>('/admin/access-rule-sets') } finally { loading.value = false }
}
onMounted(load)

function open(set?: AccessRuleSet) {
  draft.value = set ? JSON.parse(JSON.stringify({ id: set.id, version: set.version, name: set.name, description: set.description, allow: set.allow, deny: set.deny, apis: set.apis }))
    : { name: '', description: '', allow: [], deny: [], apis: [] }
}

async function save() {
  const value = draft.value!
  if (!value.name.trim()) return ElMessage.warning('请填写规则集名称')
  if (!value.allow.length) return ElMessage.warning('请至少添加一条允许规则')
  const empty = [...value.allow, ...value.deny].findIndex(rule => !Object.values(rule).some(values => values.length))
  if (empty >= 0) return ElMessage.warning('有规则还没有填写条件')
  saving.value = true
  try {
    await request(value.id ? `/admin/access-rule-sets/${value.id}` : '/admin/access-rule-sets', { method: value.id ? 'PUT' : 'POST',
      body: { name: value.name.trim(), description: value.description, allow: value.allow, deny: value.deny, version: value.version } })
    ElMessage.success(value.apis.length ? `已保存，${value.apis.length} 个接口的下一次调用起按新规则授权` : '已保存')
    draft.value = undefined
    await load()
  } finally { saving.value = false }
}

async function remove(set: AccessRuleSet) {
  if (!await confirm(`删除规则集「${set.name}」？`, '确认删除')) return
  await request(`/admin/access-rule-sets/${set.id}`, { method: 'DELETE' })
  await load()
}
</script>

<template>
  <div class="page-head">
    <div><h2>授权规则</h2><p>把常用的人员授权规则建成规则集，创建或修改接口时在「谁可以调用」中直接选择；修改规则集后，所有使用它的接口一起生效</p></div>
    <el-button type="primary" :disabled="loading" @click="open()">新建规则集</el-button>
  </div>
  <el-card v-loading="loading" shadow="never">
    <el-table :data="sets" empty-text="还没有授权规则集">
      <el-table-column label="名称" min-width="160"><template #default="{ row }"><strong>{{ row.name }}</strong><div v-if="row.description" class="muted">{{ row.description }}</div></template></el-table-column>
      <el-table-column label="规则" min-width="260">
        <template #default="{ row }">
          <div v-for="(rule, index) in row.allow" :key="`allow-${index}`" class="rule-line"><el-tag size="small" type="success">允许</el-tag>{{ describe(rule) }}</div>
          <div v-for="(rule, index) in row.deny" :key="`deny-${index}`" class="rule-line"><el-tag size="small" type="danger">拒绝</el-tag>{{ describe(rule) }}</div>
        </template>
      </el-table-column>
      <el-table-column label="使用接口" min-width="150">
        <template #default="{ row }">
          <el-popover v-if="row.apis.length" placement="top" :width="360" trigger="hover">
            <template #reference><el-button link type="primary">{{ row.apis.length }} 个接口</el-button></template>
            <div class="api-list"><div v-for="api in row.apis" :key="api.id">{{ api.name }} · {{ MODE_LABELS[api.mode as keyof typeof MODE_LABELS] }}{{ api.enabled ? '' : '（未启用）' }}</div></div>
          </el-popover>
          <span v-else class="muted">未使用</span>
        </template>
      </el-table-column>
      <el-table-column label="最近修改" min-width="170"><template #default="{ row }">{{ formatTime(row.updatedAt) }}<div class="muted">{{ row.updatedBy ?? '' }} · 版本 {{ row.version }}</div></template></el-table-column>
      <el-table-column label="操作" width="130" fixed="right">
        <template #default="{ row }">
          <el-tooltip :disabled="!locked(row)" content="该规则集用于自助 SQL 接口，只有租户管理员可以修改">
            <span><el-button link type="primary" :disabled="loading || locked(row)" @click="open(row)">编辑</el-button>
            <el-button link type="danger" :disabled="loading || locked(row) || row.apis.length > 0" :title="row.apis.length ? '仍有接口使用，不能删除' : ''" @click="remove(row)">删除</el-button></span>
          </el-tooltip>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <el-dialog :model-value="!!draft" :title="draft?.id ? '编辑授权规则集' : '新建授权规则集'" width="760px" :close-on-click-modal="false" :show-close="!saving" @close="draft = undefined">
    <el-form v-if="draft" label-position="top" @submit.prevent="save">
      <el-alert v-if="draft.apis.length" type="warning" :closable="false" class="usage-alert" :title="`${draft.apis.length} 个接口正在使用这个规则集，保存后它们的下一次调用起按新规则授权`" />
      <el-form-item label="名称" required><el-input v-model="draft.name" maxlength="100" placeholder="如 运营部全员、各区县支局长" /></el-form-item>
      <el-form-item label="说明"><el-input v-model="draft.description" maxlength="1000" placeholder="选填：适用于哪些接口、谁负责维护" /></el-form-item>
      <p class="muted">每组内所有条件同时满足，组间任一满足。同一条件多选为任一命中；拒绝规则优先。人员必须存在于当前目录。</p>
      <AccessRulesEditor v-model="draft" />
    </el-form>
    <template #footer><el-button :disabled="saving" @click="draft = undefined">取消</el-button><el-button type="primary" :loading="saving" @click="save">保存</el-button></template>
  </el-dialog>
</template>

<style scoped>
.rule-line { display: flex; gap: 8px; align-items: baseline; line-height: 1.6; }
.rule-line + .rule-line { margin-top: 4px; }
.api-list { max-height: 300px; overflow: auto; }
.api-list > div + div { margin-top: 8px; }
.usage-alert { margin-bottom: 16px; }
</style>
