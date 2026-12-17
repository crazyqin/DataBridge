<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import { request } from '../api'
import { agentPrompt, credential, curlExample, findEntry, type Document } from '../api-doc.ts'
import { copyText } from '../clipboard.ts'

/** How to call one enabled API from an agent: a prompt to paste into a Skill or a conversation. */
const props = defineProps<{ path: string; method: string; doc?: Document; published?: boolean }>()
const emit = defineEmits<{ close: [] }>()

const doc = ref<Document | undefined>(props.doc)
const loading = ref(false)
const entry = computed(() => doc.value && findEntry(doc.value, props.path, props.method))
const auth = computed(() => entry.value && credential(doc.value!, entry.value.operation))

// The agent reads the credential from an environment variable; the name is remembered in this browser, per kind.
const envKey = computed(() => `databridge.agentTokenEnv.${auth.value?.kind ?? 'identity'}`)
const tokenEnv = ref('')
watch(auth, value => {
  if (value) tokenEnv.value = localStorage.getItem(envKey.value) ?? (value.kind === 'apiKey' ? 'DATABRIDGE_API_KEY' : 'X_TELE_TOKEN')
}, { immediate: true })
watch(tokenEnv, value => { if (auth.value && value.trim()) localStorage.setItem(envKey.value, value.trim()) })
const prompt = computed(() => entry.value ? agentPrompt(doc.value!, entry.value, tokenEnv.value.trim() || 'X_TELE_TOKEN') : '')

async function copy(text: string) {
  if (await copyText(text)) ElMessage.success('已复制')
  else ElMessage.warning('浏览器不允许复制，请手动选择文本复制')
}
onMounted(async () => {
  if (doc.value) return
  loading.value = true
  try { doc.value = await request<Document>('/admin/api-docs') } finally { loading.value = false }
})
</script>

<template>
  <el-dialog :model-value="true" :title="published ? '接口已启用 · 在 Agent 中调用' : '在 Agent 中调用'" width="720px" @close="emit('close')">
    <div v-loading="loading" class="agent-guide">
      <el-alert v-if="published" type="success" :closable="false" show-icon title="第一个接口已经可以调用了。把下面的提示词交给 Agent，它就会按提示调用这个接口。" />
      <el-empty v-if="doc && !entry" description="接口文档中找不到这个接口：只有已启用的接口才能调用。" />
      <template v-if="entry && auth">
        <p class="muted">复制提示词，粘贴到 Skill 的说明（如 <code>SKILL.md</code>）或直接发给 Agent。花括号中的值由 Agent 按用户的要求填写。</p>
        <div v-if="auth.kind !== 'public'" class="env-field">
          <label for="agent-token-env">凭证所在的环境变量</label>
          <el-input id="agent-token-env" v-model="tokenEnv" class="mono" style="width: 240px" />
          <span class="muted">{{ auth.kind === 'identity' ? 'Agent 运行环境中存放使用者本人身份凭证的变量，接口按这个人的权限放行' : '存放调用密钥的变量；Key 在「调用密钥」中创建并授权此接口' }}</span>
        </div>
        <el-input :model-value="prompt" type="textarea" readonly :autosize="{ minRows: 6, maxRows: 14 }" class="mono" aria-label="给 Agent 的提示词" />
        <div class="guide-actions"><el-button type="primary" @click="copy(prompt)">复制提示词</el-button><el-button @click="copy(curlExample(doc!, entry))">复制 curl 示例</el-button></div>
        <p class="muted guide-foot">调用后可在「调用日志」中查看每次请求的结果和失败原因；接口参数变化后，请重新复制提示词。</p>
      </template>
    </div>
    <template #footer><el-button type="primary" @click="emit('close')">完成</el-button></template>
  </el-dialog>
</template>

<style scoped>
.agent-guide { min-height: 120px; }
.agent-guide > .el-alert { margin-bottom: 14px; }
.agent-guide p { margin: 0 0 12px; line-height: 1.8; font-size: 12px; }
.agent-guide code { background: var(--soft); color: var(--accent); padding: 1px 6px; border-radius: 4px; }
.env-field { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-bottom: 12px; font-size: 12px; }
.env-field label { color: var(--secondary); font-weight: 600; }
.guide-actions { display: flex; gap: 8px; margin-top: 10px; }
.guide-foot { margin: 12px 0 0 !important; }
</style>
