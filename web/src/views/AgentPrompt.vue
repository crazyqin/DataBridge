<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, ref, watch } from 'vue'
import { agentPrompt, credential, curlExample, type Document, type Entry } from '../api-doc.ts'
import { copyText } from '../clipboard.ts'

/** The prompt that tells an agent how to call one API, with the environment variable its credential comes from. */
const props = defineProps<{ doc: Document; entry: Entry }>()

const auth = computed(() => credential(props.doc, props.entry.operation))
// The agent reads the credential from an environment variable; the name is remembered in this browser, per kind.
const envKey = computed(() => `databridge.agentTokenEnv.${auth.value.kind}`)
const tokenEnv = ref('')
watch(envKey, key => { tokenEnv.value = localStorage.getItem(key) ?? (auth.value.kind === 'apiKey' ? 'DATABRIDGE_API_KEY' : 'X_TELE_TOKEN') }, { immediate: true })
watch(tokenEnv, value => { if (value.trim()) localStorage.setItem(envKey.value, value.trim()) })
const prompt = computed(() => agentPrompt(props.doc, props.entry, tokenEnv.value.trim() || 'X_TELE_TOKEN'))

async function copy(text: string) {
  if (await copyText(text)) ElMessage.success('已复制')
  else ElMessage.warning('浏览器不允许复制，请手动选择文本复制')
}
</script>

<template>
  <div class="agent-prompt">
    <p class="muted">复制提示词，粘贴到 Skill 的说明（如 <code>SKILL.md</code>）或直接发给 Agent。花括号中的值由 Agent 按用户的要求填写。</p>
    <div v-if="auth.kind !== 'public'" class="env-field">
      <label :for="`env-${entry.operation.operationId}`">凭证所在的环境变量</label>
      <el-input :id="`env-${entry.operation.operationId}`" v-model="tokenEnv" class="mono" style="width: 240px" />
      <span class="muted">{{ auth.kind === 'identity' ? '提示词只写变量名，不包含真实凭证；Agent 运行环境中存放使用者本人的身份凭证' : '存放调用密钥的变量；Key 在「调用密钥」中创建并授权此接口' }}</span>
    </div>
    <el-input :model-value="prompt" type="textarea" readonly :autosize="{ minRows: 5, maxRows: 12 }" class="mono" aria-label="给 Agent 的提示词" />
    <div class="prompt-actions"><el-button type="primary" @click="copy(prompt)">复制提示词</el-button><el-button @click="copy(curlExample(doc, entry))">复制 curl 示例</el-button></div>
  </div>
</template>

<style scoped>
.agent-prompt p { margin: 0 0 12px; line-height: 1.8; font-size: 12px; }
.agent-prompt code { background: var(--soft); color: var(--accent); padding: 1px 6px; border-radius: 4px; }
.env-field { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-bottom: 12px; font-size: 12px; }
.env-field label { color: var(--secondary); font-weight: 600; }
.prompt-actions { display: flex; gap: 8px; margin-top: 10px; }
.prompt-actions .el-button + .el-button { margin-left: 0; }
</style>
