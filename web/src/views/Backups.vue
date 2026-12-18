<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { formatBytes, formatTime, request } from '../api'
import UiIcon from '../components/UiIcon.vue'

interface Backup {
  id: number; filename: string; status: 'RUNNING' | 'READY' | 'FAILED'; stage: string | null; check: 'quick' | 'full'
  createdAt: string; finishedAt: string | null; snapshotAt: string | null; createdBy: string
  schemaVersion: number | null; appVersion: string | null; checkResult: string | null; checkOk: boolean | null
  dbBytes: number | null; dbSha256: string | null; archiveBytes: number | null; archiveSha256: string | null; error: string | null
}

const items = ref<Backup[]>([])
const loading = ref(false)
const starting = ref(false)
let timer = 0

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try { items.value = await request<Backup[]>('/admin/backups', { silent: quiet }) } finally { loading.value = false }
  clearTimeout(timer)
  if (items.value.some(item => item.status === 'RUNNING')) timer = window.setTimeout(() => void load(true).catch(() => {}), 2000)
}

async function start(check: 'quick' | 'full') {
  starting.value = true
  try {
    await request('/admin/backups', { method: 'POST', body: { check } })
    ElMessage.success('已开始备份，完成后可下载')
    await load(true)
  } finally { starting.value = false }
}

async function remove(item: Backup) {
  try {
    await ElMessageBox.confirm(`删除备份 ${item.filename}？删除后无法恢复。`, '删除备份', { type: 'warning', confirmButtonText: '删除' })
  } catch { return }
  await request(`/admin/backups/${item.id}`, { method: 'DELETE' })
  await load(true)
}

onMounted(() => load())
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="page-head">
    <div><h2>数据库备份</h2><p class="muted">服务运行期间生成一致性数据库备份：通过 SQLite 在线备份接口从同一个读取快照复制，不直接复制正在写入的数据库和 WAL 文件；完成后检查副本完整性并计算 SHA-256。</p></div>
    <div class="page-actions">
      <el-button :loading="loading" @click="load()"><UiIcon name="refresh" />刷新</el-button>
      <el-button :loading="starting" @click="start('full')">备份并完整检查</el-button>
      <el-button type="primary" :loading="starting" @click="start('quick')">立即备份</el-button>
    </div>
  </div>

  <el-card shadow="never" v-loading="loading">
    <el-table :data="items" empty-text="还没有在线备份">
      <el-table-column label="开始时间" min-width="160"><template #default="{ row }">{{ formatTime(row.createdAt) }}<div class="muted">{{ row.createdBy }}</div></template></el-table-column>
      <el-table-column label="状态" width="150">
        <template #default="{ row }">
          <el-tag :type="row.status === 'READY' ? (row.checkOk ? 'success' : 'danger') : row.status === 'FAILED' ? 'danger' : 'info'">
            {{ row.status === 'READY' ? (row.checkOk ? '可用' : '检查未通过') : row.status === 'FAILED' ? '失败' : '进行中' }}
          </el-tag>
          <div v-if="row.stage" class="muted">{{ row.stage }}</div>
        </template>
      </el-table-column>
      <el-table-column label="完整性检查" min-width="140">
        <template #default="{ row }">
          <span v-if="row.checkResult" :title="row.checkResult">{{ row.check === 'full' ? 'integrity_check' : 'quick_check' }}：{{ row.checkResult.split('\n')[0] }}</span>
          <span v-else-if="!row.error" class="muted">—</span>
          <div v-if="row.status === 'FAILED' && row.error" class="error">{{ row.error }}</div>
        </template>
      </el-table-column>
      <el-table-column label="数据库 / 备份包" min-width="150">
        <template #default="{ row }">{{ formatBytes(row.dbBytes) }} / {{ formatBytes(row.archiveBytes) }}
          <div v-if="row.schemaVersion" class="muted">v{{ row.appVersion }} · 结构版本 {{ row.schemaVersion }}</div></template>
      </el-table-column>
      <el-table-column label="SHA-256" min-width="200">
        <template #default="{ row }">
          <div v-if="row.dbSha256" class="hash" :title="row.dbSha256">数据库 {{ row.dbSha256.slice(0, 16) }}…</div>
          <div v-if="row.archiveSha256" class="hash" :title="row.archiveSha256">备份包 {{ row.archiveSha256.slice(0, 16) }}…</div>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="140" fixed="right">
        <template #default="{ row }">
          <a v-if="row.status === 'READY'" class="el-button el-button--primary is-link" :href="`/admin/backups/${row.id}/download`">下载</a>
          <el-button v-if="row.status !== 'RUNNING'" link type="danger" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <el-card shadow="never" class="section">
    <template #header><strong>说明与恢复步骤</strong></template>
    <ul class="notes">
      <li>备份包（tar.gz）包含 <code>databridge.db</code>、<code>secret.key</code>、<code>manifest.json</code>（版本、检查结果和 SHA-256）和恢复说明 <code>RESTORE.txt</code>。<code>secret.key</code> 可解密数据源密码等配置，备份包只能由平台管理员下载，下载会记入操作审计，请妥善保管。</li>
      <li>保留最近 3 份完整性检查通过的备份，保存在数据卷的 <code>backups/online/</code> 目录；需要约两倍数据库大小的磁盘空间。检查未通过的备份标记为失败、删除备份包、保留检查结果，不占用保留名额。失败时不留下未完成的文件，也不影响正在运行的服务。同一时间只能进行一个备份。</li>
      <li>复制期间数据库日志暂时无法回写到复制开始之后，批量同步会相应放慢；接口调用不受影响。</li>
      <li>恢复：停止容器 → 先用 <code>scripts/backup.sh</code> 备份当前数据卷 → 把备份包中的 <code>databridge.db</code> 和 <code>secret.key</code> 复制到数据卷并删除 <code>databridge.db-wal</code>、<code>databridge.db-shm</code> → 用不低于备份时版本的镜像启动。管理页面不提供直接覆盖生产数据库的操作。</li>
      <li>停服备份脚本 <code>scripts/backup.sh</code> 照常可用。</li>
    </ul>
  </el-card>
</template>

<style scoped>
.section { margin-top: 16px; }
.hash { font-family: var(--el-font-family-mono, monospace); font-size: 12px; }
.error { color: var(--el-color-danger); }
.notes { margin: 0; padding-left: 18px; line-height: 1.9; font-size: 13px; }
</style>
