<script setup lang="ts">
import { computed } from 'vue'
import { MODE_LABELS, type AccessRuleSet } from '../api'
import { impactSummary } from '../rule-sets.ts'
// Confirms a change of a set in use (saving an edit, or restoring a version), with what it affects as the server
// reported it just now. The slot holds warnings of the change itself, such as conditions the directory no longer has.
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ set: AccessRuleSet; action: string; busy?: boolean; reconfirm?: boolean }>()
const emit = defineEmits<{ confirm: [] }>()
const summary = computed(() => impactSummary(props.set.apis))
</script>

<template>
  <el-dialog v-model="open" :title="`确认${action}`" width="620px" append-to-body :close-on-click-modal="false" :show-close="!busy">
    <el-alert v-if="reconfirm" type="warning" :closable="false" show-icon class="block" title="确认期间规则集或使用它的接口发生了变化，以下是最新的影响范围，请重新确认" />
    <dl class="facts">
      <div><dt>规则集</dt><dd>「{{ set.name }}」</dd></div>
      <div><dt>版本</dt><dd>当前第 {{ set.version }} 版 → 保存后第 {{ set.version + 1 }} 版</dd></div>
      <div><dt>受影响接口</dt><dd><strong>{{ summary.total }}</strong> 个（已启用 {{ summary.enabled }} 个）</dd></div>
    </dl>
    <div class="modes">
      <span v-for="item in summary.byMode" :key="item.mode" class="mode" :class="{ none: !item.count, sql: item.mode === 'SQL' && item.count }">{{ MODE_LABELS[item.mode] }} <strong>{{ item.count }}</strong></span>
    </div>
    <el-collapse class="block">
      <el-collapse-item :title="`查看关联接口（${summary.total}）`" name="apis">
        <div v-for="api in set.apis" :key="api.id" class="api-line"><span>{{ api.name }}</span><span class="muted">{{ MODE_LABELS[api.mode] }}</span><el-tag size="small" :type="api.enabled ? 'success' : 'info'">{{ api.enabled ? '已启用' : '未启用' }}</el-tag></div>
      </el-collapse-item>
    </el-collapse>
    <el-alert v-if="summary.sql.length" type="error" :closable="false" show-icon class="block"
      :title="`涉及 ${summary.sql.length} 个自助 SQL 接口：这些接口的调用人可以直接对数据库执行 SQL，修改授权规则会改变谁能读取这些数据（${summary.sql.map(api => api.name).join('、')}）`" />
    <el-alert type="warning" :closable="false" show-icon class="block" :title="`确认后，以上 ${summary.total} 个接口都将在下一次调用时按新规则授权，不需要重新保存接口`" />
    <slot />
    <template #footer><el-button :disabled="busy" @click="open = false">取消</el-button><el-button type="primary" :loading="busy" @click="emit('confirm')">确认{{ action }}</el-button></template>
  </el-dialog>
</template>

<style scoped>
.facts { display: grid; gap: 6px; margin: 0 0 12px; }
.facts div { display: flex; gap: 12px; }
.facts dt { width: 90px; color: var(--el-text-color-secondary); }
.facts dd { margin: 0; }
.modes { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.mode { padding: 2px 10px; border-radius: 12px; background: var(--el-fill-color-light); }
.mode.none { opacity: .55; }
.mode.sql { background: var(--el-color-danger-light-9); color: var(--el-color-danger); }
.block { margin-bottom: 12px; }
.api-line { display: flex; gap: 12px; align-items: center; line-height: 2; }
</style>
