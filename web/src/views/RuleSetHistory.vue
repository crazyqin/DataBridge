<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatTime, MODE_LABELS, request, RULE_SET_ACTIONS, type RuleSetVersion } from '../api'
import RuleDiff from './RuleDiff.vue'
import RuleList from './RuleList.vue'
// The versions of the tenant's rule sets, deleted sets' included: what each version allowed, who saved it and when,
// how two versions differ, and restoring one (for a set that still exists; the page confirms and saves it).
interface HistoryItem { id: number; name: string; version: number; action: RuleSetVersion['action']; changedBy: string | null; changedAt: string; versions: number; deleted: boolean }
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ ruleSetId?: number; canRestore: (id: number) => boolean }>()
const emit = defineEmits<{ restore: [version: RuleSetVersion] }>()
const sets = ref<HistoryItem[]>([])
const setId = ref<number>()
const versions = ref<RuleSetVersion[]>([])
const viewing = ref<RuleSetVersion>()
const compare = ref<{ before?: number; after?: number }>({})
const loading = ref(false)
const kept = computed(() => versions.value.filter(item => item.action !== 'DELETE'))
const deletion = computed(() => versions.value.find(item => item.action === 'DELETE'))
const current = computed(() => deletion.value ? undefined : kept.value[0]?.version)
const pick = (version?: number) => kept.value.find(item => item.version === version)

async function loadSets() {
  loading.value = true
  try { sets.value = await request<HistoryItem[]>('/admin/access-rule-sets/history') } finally { loading.value = false }
}
async function show(id: number) {
  loading.value = true
  try {
    versions.value = await request<RuleSetVersion[]>(`/admin/access-rule-sets/${id}/versions`)
    setId.value = id
    viewing.value = undefined
    // Newest against the one before it, to begin with.
    compare.value = { after: kept.value[0]?.version, before: kept.value[1]?.version }
  } finally { loading.value = false }
}
function back() { setId.value = undefined; versions.value = []; void loadSets() }
watch(open, value => {
  if (!value) return
  if (props.ruleSetId) void show(props.ruleSetId); else back()
}, { immediate: true })
/** After a restore the page saved, the versions are read again. */
defineExpose({ reload: () => setId.value ? show(setId.value) : loadSets() })
</script>

<template>
  <el-dialog v-model="open" title="授权规则集历史版本" width="900px" append-to-body>
    <div v-loading="loading">
      <template v-if="!setId">
        <p class="muted">每次新建、修改、恢复和删除规则集都会保存完整的版本快照，永久保留且不能修改；已删除的规则集也可以查看。2.6.0 之前的修改没有留存，升级时只保存了当时的版本。</p>
        <el-table :data="sets" empty-text="还没有历史版本">
          <el-table-column label="规则集" min-width="160"><template #default="{ row }"><strong>{{ row.name }}</strong> <el-tag v-if="row.deleted" size="small" type="info">已删除</el-tag></template></el-table-column>
          <el-table-column label="最新版本" width="100"><template #default="{ row }">第 {{ row.version }} 版</template></el-table-column>
          <el-table-column label="留存版本" width="100"><template #default="{ row }">{{ row.versions }} 个</template></el-table-column>
          <el-table-column label="最近变更" min-width="200"><template #default="{ row }">{{ RULE_SET_ACTIONS[row.action as RuleSetVersion['action']] }} · {{ row.changedBy ?? '—' }} · {{ formatTime(row.changedAt) }}</template></el-table-column>
          <el-table-column label="操作" width="90"><template #default="{ row }"><el-button link type="primary" @click="show(row.id)">查看版本</el-button></template></el-table-column>
        </el-table>
      </template>
      <template v-else>
        <div class="head">
          <el-button v-if="!ruleSetId" link @click="back">← 全部规则集</el-button>
          <strong>「{{ kept[0]?.name ?? deletion?.name }}」</strong>
          <el-tag v-if="deletion" type="info" size="small">已于 {{ formatTime(deletion.changedAt) }} 被 {{ deletion.changedBy ?? '—' }} 删除</el-tag>
        </div>
        <el-table :data="versions" size="small">
          <el-table-column label="版本" width="90"><template #default="{ row }">{{ row.action === 'DELETE' ? '—' : `第 ${row.version} 版` }}<el-tag v-if="row.version === current && row.action !== 'DELETE'" size="small" type="success" class="tag">当前</el-tag></template></el-table-column>
          <el-table-column label="操作类型" width="140"><template #default="{ row }">{{ RULE_SET_ACTIONS[row.action as RuleSetVersion['action']] }}{{ row.restoredFrom ? `（自第 ${row.restoredFrom} 版）` : '' }}</template></el-table-column>
          <el-table-column label="修改人" width="110"><template #default="{ row }">{{ row.changedBy ?? '—' }}</template></el-table-column>
          <el-table-column label="时间" min-width="160"><template #default="{ row }">{{ formatTime(row.changedAt) }}</template></el-table-column>
          <el-table-column label="规则" width="120"><template #default="{ row }">允许 {{ row.allow.length }} · 拒绝 {{ row.deny.length }}</template></el-table-column>
          <el-table-column label="关联接口" width="90"><template #default="{ row }">{{ row.apis.length }} 个</template></el-table-column>
          <el-table-column label="" width="150">
            <template #default="{ row }">
              <template v-if="row.action !== 'DELETE'">
                <el-button link type="primary" @click="viewing = row">查看</el-button>
                <el-button v-if="!deletion && row.version !== current && canRestore(row.ruleSetId)" link type="warning" @click="emit('restore', row)">恢复</el-button>
              </template>
            </template>
          </el-table-column>
        </el-table>

        <section v-if="viewing" class="panel">
          <div class="panel-head"><h4>第 {{ viewing.version }} 版 · {{ RULE_SET_ACTIONS[viewing.action] }} · {{ viewing.changedBy ?? '—' }} · {{ formatTime(viewing.changedAt) }}</h4><el-button link @click="viewing = undefined">收起</el-button></div>
          <p>名称「{{ viewing.name }}」<span v-if="viewing.description" class="muted"> · {{ viewing.description }}</span></p>
          <RuleList :rules="viewing" />
          <p class="muted apis">{{ viewing.action === 'BASELINE' ? '升级时' : '当时' }}关联接口：{{ viewing.apis.length ? viewing.apis.map(api => `${api.name}（${MODE_LABELS[api.mode]}${api.enabled ? '' : '，未启用'}）`).join('、') : '无' }}</p>
        </section>

        <section v-if="kept.length > 1" class="panel">
          <div class="panel-head"><h4>版本对比</h4>
            <div class="selects">
              <el-select v-model="compare.before" size="small" aria-label="旧版本"><el-option v-for="item in kept" :key="item.version" :value="item.version" :label="`第 ${item.version} 版`" /></el-select>
              <span>→</span>
              <el-select v-model="compare.after" size="small" aria-label="新版本"><el-option v-for="item in kept" :key="item.version" :value="item.version" :label="`第 ${item.version} 版`" /></el-select>
            </div>
          </div>
          <RuleDiff v-if="pick(compare.before) && pick(compare.after)" :before="pick(compare.before)!" :after="pick(compare.after)!" />
        </section>
      </template>
    </div>
  </el-dialog>
</template>

<style scoped>
.head { display: flex; gap: 12px; align-items: center; margin-bottom: 12px; }
.tag { margin-left: 6px; }
.panel { border-top: 1px solid var(--el-border-color-lighter); margin-top: 16px; padding-top: 8px; }
.panel-head { display: flex; justify-content: space-between; align-items: center; }
.panel-head h4 { margin: 8px 0; }
.selects { display: flex; gap: 8px; align-items: center; }
.selects .el-select { width: 110px; }
.apis { margin-top: 8px; }
</style>
