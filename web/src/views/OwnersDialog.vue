<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { confirm, request, session, type Api } from '../api'

// One API: its owners are replaced. Several: the chosen owners are added to each, and those they have stay.
const props = defineProps<{ apis: Api[] }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const single = computed(() => props.apis.length === 1 ? props.apis[0] : undefined)
const isAdmin = computed(() => session.tenant?.role === 'ADMIN')
const candidates = ref<{ username: string; name: string | null }[]>([])
const before = single.value?.owners ?? []
const owners = ref<string[]>([...before])
const loading = ref(true)
const saving = ref(false)
// An owner who is not a member (a platform administrator) stays on the list, to be kept or removed.
const options = computed(() => [...candidates.value, ...before.filter(name => !candidates.value.some(item => item.username === name)).map(username => ({ username, name: null }))])
const changed = computed(() => single.value ? owners.value.length !== before.length || owners.value.some(name => !before.includes(name)) : owners.value.length > 0)

onMounted(async () => {
  try { candidates.value = await request('/admin/api-owners') } finally { loading.value = false }
})

async function save() {
  if (saving.value || !changed.value) return
  const self = session.account!.username
  if (single.value && !isAdmin.value) {
    if (!owners.value.length) return ElMessage.warning('请至少保留一名负责人')
    if (!owners.value.includes(self) && !await confirm(`你将不再是「${single.value.name}」的负责人，之后不能再修改它。`, '确认移交')) return
  }
  saving.value = true
  try {
    if (single.value) await request(`/admin/apis/${single.value.id}/owners`, { method: 'PUT', body: { owners: owners.value, expected: before } })
    else await request('/admin/api-owners', { method: 'PATCH', body: { apiIds: props.apis.map(api => api.id), owners: owners.value } })
    ElMessage.success(single.value ? '负责人已更新' : `已为 ${props.apis.length} 个接口添加负责人`)
    emit('saved')
  } finally { saving.value = false }
}
</script>

<template>
  <el-dialog :model-value="true" :title="single ? `「${single.name}」的负责人` : '添加负责人'" width="480px" :close-on-click-modal="!saving" :close-on-press-escape="!saving" :show-close="!saving" @close="emit('close')">
    <p class="muted">{{ single ? '普通成员只能修改自己负责的接口；租户管理员可以修改全部接口。' : `为所选 ${apis.length} 个接口添加负责人，已有负责人会保留。` }}</p>
    <el-select v-model="owners" multiple filterable :loading="loading" placeholder="选择租户成员" aria-label="负责人" style="width: 100%">
      <el-option v-for="item in options" :key="item.username" :value="item.username" :label="item.name ? `${item.username}（${item.name}）` : item.username" />
    </el-select>
    <template #footer><el-button :disabled="saving" @click="emit('close')">取消</el-button><el-button type="primary" :disabled="!changed" :loading="saving" @click="save">{{ single ? '保存' : '确认添加' }}</el-button></template>
  </el-dialog>
</template>
