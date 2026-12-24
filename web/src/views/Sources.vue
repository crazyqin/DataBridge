<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import { confirm, request, type Datasource } from '../api'
import UiIcon from '../components/UiIcon.vue'

type Form = Omit<Datasource, 'id' | 'version'> & { id?: number; version?: number; password: string }

const sources = ref<Datasource[]>([])
const search = ref('')
const loading = ref(false)
const testing = ref<number>()
const visible = computed(() => sources.value.filter(source => `${source.name} ${source.database}`.toLowerCase().includes(search.value.toLowerCase())))
const form = ref<Form>()
const saving = ref(false)

const load = async () => { loading.value = true; try { sources.value = await request<Datasource[]>('/admin/datasources') } finally { loading.value = false } }
onMounted(load)

// The saved password goes only to the server it was entered for (the server insists on it).
const savedAddress = ref('')
const address = (value: { host?: string; port?: number }) => `${value.host?.trim().toLowerCase()}:${value.port}`
const passwordNeeded = computed(() => !!form.value && (!form.value.id || address(form.value) !== savedAddress.value))
function edit(source?: Datasource) {
  savedAddress.value = source ? address(source) : ''
  form.value = source
    ? { ...source, password: '' }
    : { name: '', host: '', port: 5432, database: '', username: '', password: '', ssl: 'disable', enabled: true }
}

async function save() {
  const value = form.value!
  saving.value = true
  try {
    await request(value.id ? `/admin/datasources/${value.id}` : '/admin/datasources', { method: value.id ? 'PUT' : 'POST', body: value })
    form.value = undefined
    ElMessage.success('已保存')
  } finally {
    saving.value = false
    await load()
  }
}

async function test(source: Datasource) {
  testing.value = source.id
  try {
    const result = await request<{ version: string; elapsedMs: number }>(`/admin/datasources/${source.id}/test`, { method: 'POST' })
    ElMessage.success(`连接成功（${result.elapsedMs}ms）：${result.version.split(' on ')[0]}`)
  } finally { testing.value = undefined }
}

async function remove(source: Datasource) {
  if (!await confirm(`删除数据源「${source.name}」？`, '确认删除')) return
  await request(`/admin/datasources/${source.id}`, { method: 'DELETE' })
  await load()
}

defineExpose({ edit })
</script>

<template>
  <el-card shadow="never" v-loading="loading">
    <div class="table-toolbar"><el-input v-model="search" clearable placeholder="搜索名称或数据库" style="max-width: 320px"><template #prefix><UiIcon name="search" /></template></el-input><span class="muted toolbar-count">仅支持 PostgreSQL，建议使用只读账号</span></div>
    <el-table :data="visible" empty-text="还没有数据库，点击右上角新建">
      <el-table-column prop="name" label="名称" min-width="140" />
      <el-table-column label="地址" min-width="260">
        <template #default="{ row }">{{ row.host }}:{{ row.port }}/{{ row.database }}</template>
      </el-table-column>
      <el-table-column prop="username" label="用户名" min-width="120" />
      <el-table-column prop="ssl" label="SSL" width="90" />
      <el-table-column label="状态" width="80">
        <template #default="{ row }"><el-tag :type="row.enabled ? 'success' : 'info'">{{ row.enabled ? '启用' : '停用' }}</el-tag></template>
      </el-table-column>
      <el-table-column label="操作" width="200">
        <template #default="{ row }">
          <el-button link type="primary" :loading="testing === row.id" @click="test(row)">测试连接</el-button>
          <el-button link @click="edit(row)">编辑</el-button>
          <el-button link type="danger" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <el-dialog :model-value="!!form" :title="form?.id ? '编辑数据库' : '新建数据库'" width="560px"
             :close-on-click-modal="!saving" :show-close="!saving" @close="form = undefined">
    <el-form v-if="form" label-position="top" @submit.prevent="save">
      <el-form-item label="名称"><el-input v-model="form.name" /></el-form-item>
      <el-form-item label="主机">
        <div style="display: flex; gap: 8px; width: 100%">
          <el-input v-model="form.host" placeholder="db.example.com" />
          <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" style="width: 140px" />
        </div>
      </el-form-item>
      <el-form-item label="数据库"><el-input v-model="form.database" /></el-form-item>
      <el-form-item label="用户名"><el-input v-model="form.username" autocomplete="off" /></el-form-item>
      <el-form-item label="密码" :required="passwordNeeded">
        <el-input v-model="form.password" type="password" show-password autocomplete="new-password" :placeholder="!form.id ? '' : passwordNeeded ? '主机或端口已修改，请重新填写密码' : '留空则保持原密码'" />
      </el-form-item>
      <el-form-item label="SSL">
        <el-radio-group v-model="form.ssl">
          <el-radio value="disable">不加密</el-radio>
          <el-radio value="require">加密</el-radio>
          <el-radio value="verify">加密并校验证书</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item label="启用"><el-switch v-model="form.enabled" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button :disabled="saving" @click="form = undefined">取消</el-button>
      <el-button type="primary" :loading="saving" @click="save">保存</el-button>
    </template>
  </el-dialog>
</template>
