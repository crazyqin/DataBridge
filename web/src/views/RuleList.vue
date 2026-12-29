<script setup lang="ts">
import { describeRule, type Rules } from '../rule-sets.ts'
// Rules to read, one line each, numbered as decisions name them (allow:1). person: how a staff number is shown.
defineProps<{ rules: Rules; person?: (staffNo: string) => string }>()
</script>

<template>
  <div class="rule-list">
    <div v-for="(rule, index) in rules.allow" :key="`allow-${index}`" class="rule-line"><el-tag size="small" type="success">允许 {{ index + 1 }}</el-tag><span>{{ describeRule(rule, person) }}</span></div>
    <div v-for="(rule, index) in rules.deny" :key="`deny-${index}`" class="rule-line"><el-tag size="small" type="danger">拒绝 {{ index + 1 }}</el-tag><span>{{ describeRule(rule, person) }}</span></div>
    <span v-if="!rules.allow.length && !rules.deny.length" class="muted">没有规则</span>
  </div>
</template>

<style scoped>
.rule-line { display: flex; gap: 8px; align-items: baseline; line-height: 1.6; }
.rule-line .el-tag { flex: none; }
.rule-line + .rule-line { margin-top: 4px; }
</style>
