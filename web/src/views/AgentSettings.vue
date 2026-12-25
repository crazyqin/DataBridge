<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import { formatTime, request, RequestError, type ExternalAuthTrace as Trace } from '../api'
import UiIcon from '../components/UiIcon.vue'
import ExternalAuthTrace from './ExternalAuthTrace.vue'

interface Settings {
  enabled: boolean; authConnectionId: number | null; staffBinding: string; version: number; updatedAt: string | null
  /** Shared identity services only; staffBindings are their text fields. */
  connections: { id: number; name: string; tenantName: string; staffBindings: string[] }[]
}

const settings = ref<Settings>()
const loading = ref(false)
const saving = ref(false)
const bindings = computed(() => settings.value?.connections.find(item => item.id === settings.value!.authConnectionId)?.staffBindings ?? [])

async function load() {
  loading.value = true
  try { settings.value = await request<Settings>('/admin/agent-settings') } finally { loading.value = false }
}
/** The usual staff number field is preselected; anything else is for the administrator to choose. */
function chosen() {
  result.value = failure.value = undefined
  settings.value!.staffBinding = bindings.value.includes('_auth_staff_code') ? '_auth_staff_code' : ''
}

async function save() {
  if (!settings.value || saving.value) return
  if (settings.value.enabled && !settings.value.authConnectionId) return ElMessage.warning('请选择身份服务')
  if (settings.value.authConnectionId && !settings.value.staffBinding) return ElMessage.warning('请选择工号映射')
  saving.value = true
  try {
    const { enabled, authConnectionId, staffBinding, version } = settings.value
    settings.value = await request<Settings>('/admin/agent-settings', { method: 'PUT', body: { enabled, authConnectionId: authConnectionId || null, staffBinding, version } })
    ElMessage.success('已保存，下一次请求起生效')
  } finally { saving.value = false }
}

const token = ref('')
const testing = ref(false)
const result = ref<{ staffNo: string; username: string | null; externalAuthTrace?: Trace }>()
const failure = ref<Trace>()
async function test() {
  if (!settings.value?.authConnectionId || !settings.value.staffBinding) return ElMessage.warning('请先选择身份服务和工号映射')
  if (!token.value.trim()) return ElMessage.warning('请填写测试凭证')
  testing.value = true
  result.value = failure.value = undefined
  try {
    result.value = await request('/admin/agent-settings/test', { method: 'POST', headers: { 'X-DataBridge-Test-Credential': token.value.trim() },
      body: { authConnectionId: settings.value.authConnectionId, staffBinding: settings.value.staffBinding } })
  } catch (error) {
    failure.value = error instanceof RequestError ? error.externalAuthTrace : undefined
  } finally { testing.value = false }
}

onMounted(load)
</script>

<template>
  <div class="page-head">
    <div><h2>Agent 管理</h2><p class="muted">允许员工的 agent 通过 Skill 管理接口。agent 使用本人的 X_TELE_TOKEN，经身份服务得到工号，再以「账号」页绑定了该统一工号的账号操作。</p></div>
    <div class="page-actions"><el-button :loading="loading" @click="load"><UiIcon name="refresh" />刷新</el-button></div>
  </div>
  <el-card v-if="settings" v-loading="loading" shadow="never">
    <el-form label-position="top" @submit.prevent="save">
      <el-form-item label="启用">
        <el-switch v-model="settings.enabled" aria-label="启用 Agent 管理" />
        <div class="field-help">启用后，绑定了统一工号的账号都可以使用，可以新建、修改、启停和删除接口，权限与其在页面上相同，包括平台管理员。</div>
      </el-form-item>
      <div class="form-grid">
        <el-form-item label="身份服务">
          <el-select v-model="settings.authConnectionId" clearable placeholder="选择已共享的身份服务" no-data-text="还没有共享的身份服务" :value-on-clear="null" @change="chosen">
            <el-option v-for="item in settings.connections" :key="item.id" :value="item.id" :label="`${item.name}（${item.tenantName}）`" />
          </el-select>
          <div class="field-help">只列出「共享给所有租户」的身份服务：它们只有平台管理员能修改，别人无法借此冒充工号。</div>
        </el-form-item>
        <el-form-item label="工号映射">
          <el-select v-model="settings.staffBinding" placeholder="选择文本类型的工号字段" no-data-text="请先选择身份服务"><el-option v-for="name in bindings" :key="name" :value="name" :label="name" /></el-select>
          <div class="field-help">取值与账号的统一工号逐字比较，保留前导零。</div>
        </el-form-item>
      </div>

      <div class="section-heading"><h3>测试</h3><span class="muted">按当前选择识别，不需要先保存；凭证不会保存</span></div>
      <div class="agent-test">
        <el-input v-model="token" type="password" show-password autocomplete="off" aria-label="测试凭证" placeholder="X_TELE_TOKEN 的值，不含前缀" @keydown.enter.prevent="test" />
        <el-button :loading="testing" @click="test">测试身份识别</el-button>
      </div>
      <template v-if="result">
        <el-alert v-if="result.username" type="success" :closable="false" show-icon :title="`工号 ${result.staffNo} → 账号「${result.username}」`" />
        <el-alert v-else type="warning" :closable="false" show-icon :title="`工号 ${result.staffNo} 没有绑定账号，请在「账号」页设置统一工号`" />
      </template>
      <ExternalAuthTrace v-if="result?.externalAuthTrace ?? failure" :trace="(result?.externalAuthTrace ?? failure)!" style="margin-top: 12px" />

      <div class="editor-footer">
        <span class="muted">{{ settings.updatedAt ? `上次修改 ${formatTime(settings.updatedAt)}` : '尚未配置' }}</span>
        <el-button type="primary" native-type="submit" :loading="saving">保存</el-button>
      </div>
    </el-form>
  </el-card>
</template>

<style scoped>
.agent-test { display: flex; gap: 8px; max-width: 560px; margin-bottom: 12px; }
</style>
