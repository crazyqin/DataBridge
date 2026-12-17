<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { request } from '../api'
import { findEntry, type Document } from '../api-doc.ts'
import AgentPrompt from './AgentPrompt.vue'

/** How to call one enabled API from an agent, from the API list. */
const props = defineProps<{ path: string; method: string }>()
const emit = defineEmits<{ close: [] }>()

const doc = ref<Document>()
const loading = ref(false)
const entry = computed(() => doc.value && findEntry(doc.value, props.path, props.method))
onMounted(async () => {
  loading.value = true
  try { doc.value = await request<Document>('/admin/api-docs') } finally { loading.value = false }
})
</script>

<template>
  <el-dialog :model-value="true" title="在 Agent 中调用" width="720px" @close="emit('close')">
    <div v-loading="loading" class="agent-guide">
      <el-empty v-if="doc && !entry" description="接口文档中找不到这个接口：只有已启用的接口才能调用。" />
      <AgentPrompt v-if="doc && entry" :doc="doc" :entry="entry" />
      <p v-if="entry" class="muted guide-foot">调用后可在「调用日志」中查看每次请求的结果和失败原因；接口参数变化后，请重新复制提示词。</p>
    </div>
    <template #footer><el-button type="primary" @click="emit('close')">完成</el-button></template>
  </el-dialog>
</template>

<style scoped>
.agent-guide { min-height: 120px; }
.guide-foot { margin: 12px 0 0; font-size: 12px; }
</style>
