<script setup lang="ts">
import UiIcon from './UiIcon.vue'
defineProps<{ username: string; placement: 'top-start' | 'bottom-end'; exports: boolean; tenantExports: boolean; tour?: boolean }>()
const emit = defineEmits<{ command: [command: 'password' | 'exports' | 'tenant-exports' | 'tour' | 'logout'] }>()
</script>

<template>
  <el-dropdown trigger="click" :placement="placement" @command="emit('command', $event)">
    <button type="button" class="user-chip"><span class="user-avatar">{{ username.slice(0, 1).toUpperCase() }}</span>{{ username }}<UiIcon name="chevron" class="user-caret" /></button>
    <template #dropdown><el-dropdown-menu>
      <!-- The sidebar has its own entry; on a phone the sidebar is hidden, so the tour is here too. -->
      <el-dropdown-item v-if="tour" command="tour" class="tour-menu-item">新手指引</el-dropdown-item>
      <el-dropdown-item command="password">修改密码</el-dropdown-item>
      <el-dropdown-item v-if="tenantExports" command="tenant-exports">导出本租户数据</el-dropdown-item>
      <el-dropdown-item v-if="exports" command="exports">完整导出</el-dropdown-item>
      <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
    </el-dropdown-menu></template>
  </el-dropdown>
</template>
