<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { MODE_LABELS, session } from '../api'
import TourIllustration from '../components/TourIllustration.vue'
import UiIcon from '../components/UiIcon.vue'
import { checkEnvironment, completeTour, goToStep, pauseTour, skipTour, startTour, stepTitle, tour, tourStarted, type CenterView } from '../tour'
import { AGENT_STEP, HELLO_STEPS, type EnvironmentItem } from '../tour-logic.ts'

/**
 * The tour's dialogs: the welcome (with the check that the tenant is ready), the menu behind 新手指引 and the help it
 * leads to, and the completion after the Hello API is enabled.
 */
const emit = defineEmits<{ navigate: [page: 'connections' | 'sources' | 'directory' | 'docs'] }>()

const view = computed(() => tour.center)
const isAdmin = computed(() => session.tenant?.role === 'ADMIN')
const environment = ref<EnvironmentItem[]>()
const checking = ref(false)
const ready = computed(() => environment.value?.every(item => item.state === 'ok') ?? false)
const failed = computed(() => environment.value?.some(item => item.state === 'error') ?? false)
const firstMissing = computed(() => environment.value?.find(item => item.state === 'missing'))
const MISSING_TITLES = { identity: '先配置身份服务', datasource: '先配置数据库', directory: '先同步人员目录' }
const MISSING_REASONS = {
  identity: '调用者的身份和工号来自身份服务，需要一个映射了文本类型工号的身份服务。',
  datasource: '示例 SQL 需要一个已启用的 PostgreSQL 数据源来执行，不读取业务表。',
  directory: '设置「只允许自己」需要在人员目录中按工号找到本人。',
}

async function check() {
  checking.value = true
  try { environment.value = await checkEnvironment() } finally { checking.value = false }
}
watch(view, value => { if (value === 'welcome' || value === 'env') void check() }, { immediate: true })

const go = (next: CenterView) => { tour.center = next }
/** Starting, continuing or restarting checks the environment first; the check view says what is missing. */
async function begin(restart: boolean) {
  await check()
  if (ready.value) startTour(restart)
  else go('env')
}
function close() {
  if (view.value === 'welcome') void skipTour()
  else if (view.value === 'done') void pauseTour()
  else tour.center = null
}
function fixLabel(item: EnvironmentItem) {
  if (item.fix?.by === 'self') return item.key === 'directory' ? '前往同步' : '前往配置'
  return ''
}
function fixNote(item: EnvironmentItem) {
  if (item.fix?.by === 'tenant') return '请联系租户管理员'
  if (item.fix?.by === 'platform') return item.key === 'directory' ? '共享人员目录由平台管理员维护，请联系平台管理员' : '共享身份服务由平台管理员维护，请联系平台管理员'
  return ''
}
function fix(item: EnvironmentItem) {
  if (item.fix?.by !== 'self') return
  tour.center = null
  emit('navigate', item.fix.page)
}
const stateLabel = (item: EnvironmentItem) => item.state === 'ok' ? item.detail : item.state === 'error' ? '检查失败' : item.detail

const sections = computed(() => [
  { name: '工作台', text: '接口数量、连接和最近调用一览' },
  { name: '接口管理', text: '创建、测试、启用和停用接口' },
  { name: '接口文档', text: '已启用接口的说明和给 Agent 的提示词' },
  { name: '数据维护', text: '查看定时同步的快照，录入手工维护的数据' },
  { name: '调用日志', text: '每次调用的结果、耗时和失败原因' },
  ...isAdmin.value ? [
    { name: '连接', text: '身份服务、星辰平台和数据库，通常交付时已配置好' },
    { name: '人员目录', text: '人员和部门，「谁可以调用」按它授权' },
    { name: '调用密钥', text: '给其他系统调用用的 API Key' },
    { name: '成员', text: '谁可以登录管理本租户' },
  ] : [],
])
const modes = [
  { mode: 'REALTIME', text: '每次调用执行一条 SELECT，返回最新数据，最常用' },
  { mode: 'SNAPSHOT', text: '按计划把结果存为快照，调用时读快照，适合慢查询' },
  { mode: 'MANUAL', text: '在「数据维护」中直接录入少量数据，不需要数据库' },
  { mode: 'XINGCHEN', text: '把问题转给星辰平台上已有的智能体，返回它的回答' },
  { mode: 'SQL', text: '供获授权的数据支撑人员的 Agent 自己写只读 SQL，由租户管理员配置' },
] as const
const progress = computed(() => tour.step >= AGENT_STEP ? '交给 Agent' : `第 ${tour.step || 1} / ${HELLO_STEPS.length} 步`)
function openDocs() {
  tour.center = null
  emit('navigate', 'docs')
}
</script>

<template>
  <el-dialog :model-value="!!view" width="560px" align-center class="tour-dialog" modal-class="tour-dialog-overlay" :show-close="false" :close-on-click-modal="false" @close="close">
    <TourIllustration />
    <button type="button" class="tour-dialog-close" aria-label="关闭" @click="close">×</button>

    <div v-if="view === 'welcome' || view === 'env'" v-loading="checking" class="tour-dialog-body">
      <template v-if="!environment || (ready && view === 'welcome')">
        <h2>欢迎使用数桥</h2>
        <p class="lead">创建一个仅限本人调用的 Hello 接口，<br>再把调用说明交给 Agent。</p>
        <div class="ready-chips"><span v-for="item in environment ?? []" :key="item.key"><UiIcon name="check" />{{ item.label }}</span></div>
        <div class="tour-dialog-actions"><el-button @click="skipTour">稍后再说</el-button><el-button type="primary" :disabled="!ready" @click="startTour(false)">开始体验<UiIcon name="arrow" class="trailing-icon" /></el-button></div>
        <p class="foot">示例不读取业务表，可随时退出。</p>
      </template>
      <template v-else>
        <h2>{{ failed ? '环境检查失败' : ready ? '环境已就绪' : `还差一步，${MISSING_TITLES[firstMissing!.key]}` }}</h2>
        <p class="lead">{{ failed ? '没能读取部分配置，这不代表它们没有配置。请稍后重新检查。' : ready ? '身份服务、数据库和人员目录都可以使用。' : MISSING_REASONS[firstMissing!.key] }}</p>
        <ul class="env-list">
          <li v-for="item in environment" :key="item.key">
            <span>{{ item.label }}<em v-if="item.state === 'ok'"> · {{ item.detail }}</em></span>
            <span class="env-state" :class="item.state">{{ item.state === 'ok' ? '已就绪' : stateLabel(item) }}</span>
            <div v-if="item.state === 'missing'" class="env-fix">
              <el-button v-if="fixLabel(item)" link type="primary" @click="fix(item)">{{ fixLabel(item) }}<UiIcon name="arrow" class="trailing-icon" /></el-button>
              <span v-else class="muted">{{ fixNote(item) }}</span>
            </div>
          </li>
        </ul>
        <div class="tour-dialog-actions">
          <el-button v-if="view === 'welcome'" @click="skipTour">稍后再说</el-button><el-button v-else @click="go('menu')">返回</el-button>
          <el-button v-if="ready" type="primary" @click="startTour(false)">开始体验<UiIcon name="arrow" class="trailing-icon" /></el-button>
          <el-button v-else type="primary" :loading="checking" @click="check">重新检查</el-button>
        </div>
      </template>
    </div>

    <div v-else-if="view === 'menu'" class="tour-dialog-body">
      <h2>新手指引</h2>
      <p class="lead">继续练习，或只查看你想了解的内容。</p>
      <div class="tour-options">
        <button v-if="tourStarted()" type="button" class="primary" @click="begin(false)"><span>继续上次指引<em>{{ progress }} · {{ stepTitle(tour.step) }}</em></span><UiIcon name="arrow" /></button>
        <button type="button" @click="begin(true)"><span>{{ tourStarted() ? '重新开始指引' : tour.status === 'COMPLETED' ? '重新体验 Hello 接口' : '开始体验 Hello 接口' }}</span><UiIcon name="arrow" /></button>
        <button type="button" @click="go('intro')"><span>认识数桥</span><UiIcon name="arrow" /></button>
        <button type="button" @click="go('modes')"><span>了解五种接口模式</span><UiIcon name="arrow" /></button>
        <button type="button" @click="go('agent')"><span>在 Agent 中调用</span><UiIcon name="arrow" /></button>
        <button type="button" @click="go('env')"><span>检查环境配置</span><UiIcon name="arrow" /></button>
      </div>
    </div>

    <div v-else-if="view === 'intro'" class="tour-dialog-body">
      <h2>认识数桥</h2>
      <p class="lead">在「接口管理」创建接口，启用后到「接口文档」复制给 Agent 的提示词；调用失败时，查看「调用日志」。</p>
      <dl class="tour-table"><template v-for="item in sections" :key="item.name"><dt>{{ item.name }}</dt><dd>{{ item.text }}</dd></template></dl>
      <div class="tour-dialog-actions"><el-button @click="go('menu')">返回</el-button><el-button type="primary" @click="begin(false)">开始体验</el-button></div>
    </div>

    <div v-else-if="view === 'modes'" class="tour-dialog-body">
      <h2>五种接口模式</h2>
      <p class="lead">「Skill 服务」类的前四种为业务人员的 Skill 提供数据和智能体能力；「数据支撑」类的自助 SQL 面向专业数据支撑人员。</p>
      <dl class="tour-table"><template v-for="item in modes" :key="item.mode"><dt>{{ MODE_LABELS[item.mode] }}</dt><dd>{{ item.text }}</dd></template></dl>
      <div class="tour-dialog-actions"><el-button @click="go('menu')">返回</el-button><el-button type="primary" @click="begin(false)">开始体验</el-button></div>
    </div>

    <div v-else-if="view === 'agent'" class="tour-dialog-body">
      <h2>在 Agent 中调用</h2>
      <p class="lead">接口启用后，「接口文档」中每个接口都有「在 Agent 中调用」：给出请求地址、参数格式和凭证所在的环境变量，复制提示词交给 Agent 即可。</p>
      <ul class="tour-points">
        <li>身份凭证通过 Agent 运行环境中的环境变量传递，提示词只写变量名，不要写入真实 Token。</li>
        <li>外部身份验证的接口使用正在对话的用户本人的凭证，按这个人的权限返回数据。</li>
        <li>接口参数变化后，重新复制提示词更新 Skill。</li>
      </ul>
      <div class="tour-dialog-actions"><el-button @click="go('menu')">返回</el-button><el-button type="primary" @click="openDocs">打开接口文档<UiIcon name="arrow" class="trailing-icon" /></el-button></div>
    </div>

    <div v-else-if="view === 'done'" class="tour-dialog-body">
      <h2>你的第一个接口已启用</h2>
      <p class="lead">{{ tour.published?.name ?? 'Hello' }} 已通过测试，目前仅允许本人调用。</p>
      <div v-if="tour.published" class="done-box">
        <div><strong>{{ tour.published.method }}</strong><code>{{ tour.published.path }}</code></div>
        <div v-if="tour.published.sample"><span class="muted">返回示例</span>{{ tour.published.sample }}</div>
      </div>
      <div class="tour-dialog-actions"><el-button @click="completeTour">完成指引</el-button><el-button type="primary" @click="goToStep(AGENT_STEP)">查看 Agent 调用说明<UiIcon name="arrow" class="trailing-icon" /></el-button></div>
    </div>
  </el-dialog>
</template>

<style>
.tour-dialog-overlay { background: rgba(37, 49, 75, .46); }
.tour-dialog.el-dialog { padding: 0; border-radius: 18px; overflow: hidden; position: relative; }
.tour-dialog .el-dialog__header { display: none; }
.tour-dialog .el-dialog__body { padding: 0; }
.tour-dialog-close { position: absolute; top: 14px; right: 16px; border: none; background: none; font-size: 22px; color: var(--muted); cursor: pointer; line-height: 1; }
.tour-dialog-body { padding: 22px 44px 26px; text-align: center; }
.tour-dialog-body h2 { margin: 0 0 8px; font-size: 22px; color: var(--ink); }
.tour-dialog-body .lead { margin: 0 auto 18px; max-width: 420px; font-size: 13px; line-height: 1.8; color: var(--secondary); }
.tour-dialog-body .foot { margin: 14px 0 0; font-size: 12px; color: var(--muted); }
.ready-chips { display: flex; justify-content: center; gap: 18px; margin-bottom: 20px; font-size: 13px; color: var(--secondary); }
.ready-chips span { display: inline-flex; align-items: center; gap: 6px; }
.ready-chips .ui-icon { width: 16px; height: 16px; padding: 2px; border-radius: 50%; background: #dff1e6; color: #2f8a55; }
.tour-dialog-actions { display: flex; gap: 12px; }
.tour-dialog-actions .el-button { height: 40px; }
.tour-dialog-actions .el-button + .el-button { margin-left: 0; }
.tour-dialog-actions .el-button--primary { flex: 1; }
.env-list { list-style: none; margin: 0 0 20px; padding: 12px 16px; background: #f3f6fd; border-radius: 10px; text-align: left; font-size: 13px; }
.env-list li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; padding: 6px 0; }
.env-list li em { font-style: normal; color: var(--muted); }
.env-state { font-weight: 600; }
.env-state.ok { color: #2f8a55; }
.env-state.missing { color: var(--sand); }
.env-state.error { color: #b0505d; }
.env-fix { width: 100%; font-size: 12px; }
.tour-options { display: grid; gap: 10px; }
.tour-options button { display: flex; align-items: center; justify-content: space-between; gap: 12px; text-align: left; border: 1px solid var(--line); background: #fff; border-radius: 10px; padding: 13px 16px; font-size: 14px; color: var(--ink); cursor: pointer; }
.tour-options button:hover { border-color: #b7c9ed; background: #f8faff; }
.tour-options button.primary { border-color: #b7c9ed; background: var(--accent-soft); }
.tour-options button em { display: block; margin-top: 3px; font-style: normal; font-size: 12px; color: var(--muted); }
.tour-options .ui-icon { width: 16px; height: 16px; flex-shrink: 0; }
.tour-table { display: grid; grid-template-columns: max-content 1fr; gap: 9px 18px; margin: 0 0 20px; padding: 14px 18px; background: #f3f6fd; border-radius: 10px; text-align: left; font-size: 13px; line-height: 1.6; }
.tour-table dt { color: var(--ink); font-weight: 600; }
.tour-table dd { margin: 0; color: var(--secondary); }
.tour-points { margin: 0 0 20px; padding: 14px 18px 14px 34px; background: #f3f6fd; border-radius: 10px; text-align: left; font-size: 13px; line-height: 1.8; color: var(--secondary); }
.done-box { display: grid; gap: 6px; margin-bottom: 20px; padding: 14px 18px; background: #f3f6fd; border-radius: 10px; text-align: left; font-size: 13px; }
.done-box strong { margin-right: 12px; }
.done-box code { overflow-wrap: anywhere; }
.done-box .muted { margin-right: 12px; }
@media (max-width: 640px) { .tour-dialog-body { padding: 18px 20px 22px; } .tour-dialog.el-dialog { width: calc(100vw - 24px) !important; } }
</style>
