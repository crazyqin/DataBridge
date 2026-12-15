<script setup lang="ts">
import { FIELD_TYPES, FIELD_TYPE_LABELS, type Field } from '../api'

/** unused: names to mark as not used where they should be, such as parameters missing from the SQL. */
defineProps<{ addLabel?: string; unused?: string[] }>()
const fields = defineModel<Field[]>({ required: true })
</script>

<template>
  <div style="width: 100%">
    <el-table :data="fields" size="small" class="field-table" empty-text="暂无，点击下方添加">
      <el-table-column label="字段名">
        <template #default="{ row }"><el-input v-model="row.name" /></template>
      </el-table-column>
      <el-table-column label="类型" width="150">
        <template #default="{ row }">
          <el-select v-model="row.type"><el-option v-for="type in FIELD_TYPES" :key="type" :value="type" :label="FIELD_TYPE_LABELS[type]" /></el-select>
        </template>
      </el-table-column>
      <el-table-column label="必填" width="70">
        <template #default="{ row }"><el-switch v-model="row.required" /></template>
      </el-table-column>
      <el-table-column width="70">
        <template #default="{ $index }"><el-button link type="danger" @click="fields.splice($index, 1)">删除</el-button></template>
      </el-table-column>
    </el-table>
    <el-button text type="primary" @click="fields.push({ name: '', type: 'string', required: false })">+ {{ addLabel ?? '添加字段' }}</el-button>
    <!-- Below the table, not in its cells: the table does not redraw a cell for a change that is not in its rows. -->
    <div v-if="unused?.length" class="field-unused"><el-tag size="small" type="warning">SQL 中未使用</el-tag>{{ unused.join('、') }}</div>
  </div>
</template>

<style scoped>
.field-table :deep(.el-table__empty-block) { min-height: 60px; }
.field-unused { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--el-color-warning-dark-2, #b88230); }
</style>
