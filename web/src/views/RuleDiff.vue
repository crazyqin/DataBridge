<script setup lang="ts">
import { computed } from 'vue'
import { diffRules, type Rules } from '../rule-sets.ts'
// How the rules of one version became those of another: rules added, removed or changed, and in changed rules the
// conditions added (+) and removed (−).
const props = defineProps<{ before: Rules; after: Rules }>()
const diff = computed(() => diffRules(props.before, props.after))
const groups = [{ key: 'allow', label: '允许规则', prefix: '允许' }, { key: 'deny', label: '拒绝规则', prefix: '拒绝' }] as const
const statuses = { same: { label: '未变', type: 'info' }, added: { label: '新增', type: 'success' }, removed: { label: '删除', type: 'danger' }, changed: { label: '修改', type: 'warning' } } as const
</script>

<template>
  <div class="rule-diff">
    <el-alert v-if="!diff.changed" type="info" :closable="false" title="两个版本的授权规则相同" />
    <section v-for="group in groups" :key="group.key">
      <h4>{{ group.label }}</h4>
      <p v-if="!diff[group.key].length" class="muted">两个版本都没有{{ group.label }}</p>
      <div v-for="(change, index) in diff[group.key]" :key="index" class="change" :class="change.status">
        <div class="change-head">
          <el-tag size="small" :type="statuses[change.status].type">{{ statuses[change.status].label }}</el-tag>
          <strong>{{ change.after ? `${group.prefix} ${change.after}` : `原${group.prefix} ${change.before}` }}</strong>
          <span v-if="change.after && change.before && change.before !== change.after" class="muted">（原{{ group.prefix }} {{ change.before }}）</span>
        </div>
        <div v-for="field in change.fields" :key="field.key" class="field">
          <span class="field-label">{{ field.label }}</span>
          <span v-for="value in field.kept" :key="`k-${value}`" class="value">{{ value }}</span>
          <span v-for="value in field.added" :key="`a-${value}`" class="value added">+ {{ value }}</span>
          <span v-for="value in field.removed" :key="`r-${value}`" class="value removed">− {{ value }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.rule-diff h4 { margin: 16px 0 8px; }
.change { border: 1px solid var(--el-border-color-lighter); border-radius: 6px; padding: 8px 12px; margin-bottom: 8px; }
.change.same { opacity: .7; }
.change.added { border-color: var(--el-color-success-light-5); }
.change.removed { border-color: var(--el-color-danger-light-5); }
.change.changed { border-color: var(--el-color-warning-light-5); }
.change-head { display: flex; gap: 8px; align-items: center; margin-bottom: 4px; }
.field { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; line-height: 1.8; }
.field-label { color: var(--el-text-color-secondary); min-width: 110px; }
.value { padding: 0 6px; border-radius: 4px; background: var(--el-fill-color-light); }
.value.added { background: var(--el-color-success-light-9); color: var(--el-color-success-dark-2); }
.value.removed { background: var(--el-color-danger-light-9); color: var(--el-color-danger); text-decoration: line-through; }
</style>
