<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue'
import { decidingRule, formatTime, MODE_LABELS, request, RULE_SET_ACTIONS, type RuleSetVersion, type Api, type CallDetails, type CallStage, type LogWindow } from '../api'
import ExternalAuthTrace from './ExternalAuthTrace.vue'
import RuleList from './RuleList.vue'
import UiIcon from '../components/UiIcon.vue'

interface LogItem { id: number; requestId: string; at: string; apiId: number | null; apiName: string | null; mode: string | null; elapsedMs: number; rowCount: number; ok: boolean; error: string | null; hasExternalAuth: boolean; hasRequest: boolean; requestExpired?: boolean; authExpired?: boolean; method: string | null; path: string | null; status: number | null
  /** The administrator whose test in the API editor this was (self-service SQL tests are kept like calls). */
  testBy?: string | null }

const props = defineProps<{ failedWindow?: LogWindow }>()
const apis = ref<Api[]>([])
const items = ref<LogItem[]>([])
const loading = ref(false)
let sequence = 0
const nextBefore = ref<number | null>(null)
const detail = ref<CallDetails>()
// The rule set version a call was authorized by, as kept then; missing says why there is none, never current rules instead.
const ruleSetView = ref<{ version?: RuleSetVersion; missing?: string }>()
const ruleSetBusy = ref(false)
async function showRuleSet() {
  ruleSetBusy.value = true
  try {
    ruleSetView.value = { version: await request<RuleSetVersion>(`/admin/logs/${detailRow.value!.id}/authorization-rules`, { silent: true }) }
  } catch (error) {
    ruleSetView.value = { missing: (error as Error).message }
  } finally { ruleSetBusy.value = false }
}
const detailRow = ref<LogItem>()
const detailTab = ref('request')
const showDetail = ref(false)
const loadingDetail = ref<number>()
const stages: Record<CallStage, string> = { request: '读取请求', routing: '匹配接口', access: '访问检查', identity: '身份验证', authorization: '权限检查',
  query: '参数校验与查询', forward: '参数校验与转发', response: '生成响应', stream: '流式传输' }
const authLabels = { PUBLIC: '公开访问', API_KEY: 'API Key', EXTERNAL: '外部身份验证' }
const bytes = (value: number) => value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 / 1024).toFixed(1)} MiB`
const filter = reactive({ apiId: undefined as number | undefined, ok: props.failedWindow ? false : undefined as boolean | undefined,
  // The overview's failure count is of calls only.
  origin: props.failedWindow ? 'CALL' : undefined as 'CALL' | 'TEST' | undefined,
  range: props.failedWindow ? [new Date(props.failedWindow.from), new Date(props.failedWindow.to)] as [Date, Date] : null })

watch(() => props.failedWindow, value => {
  filter.apiId = undefined
  filter.origin = value ? 'CALL' : undefined
  filter.ok = value ? false : undefined
  filter.range = value ? [new Date(value.from), new Date(value.to)] : null
  load()
})

/** The filters of the calls listed; 加载更多 continues with them, not with ones chosen since. */
let listed = ''
async function load(more = false) {
  const current = ++sequence
  loading.value = true
  try {
    const params = new URLSearchParams(more ? listed : '')
    if (!more) {
      if (filter.apiId) params.set('apiId', String(filter.apiId))
      if (filter.ok !== undefined) params.set('ok', String(filter.ok))
      if (filter.origin) params.set('origin', filter.origin)
      if (filter.range) {
        params.set('from', filter.range[0].toISOString())
        params.set('to', filter.range[1].toISOString())
      }
    }
    const filters = params.toString()
    if (more && nextBefore.value) params.set('before', String(nextBefore.value))
    const page = await request<{ items: LogItem[]; nextBefore: number | null }>(`/admin/logs?${params}`)
    if (current !== sequence) return
    listed = filters
    items.value = more ? [...items.value, ...page.items] : page.items
    nextBefore.value = page.nextBefore
  } finally { if (current === sequence) loading.value = false }
}

const apiName = (id: number | null) => apis.value.find(api => api.id === id)?.name ?? (id === null ? '未匹配接口' : `已删除接口 #${id}`)

async function inspect(row: LogItem) {
  loadingDetail.value = row.id
  try {
    const value = await request<CallDetails>(`/admin/logs/${row.id}/details`)
    if (loadingDetail.value !== row.id) return
    detail.value = value
    detailRow.value = row
    detailTab.value = 'request'
    showDetail.value = true
  } finally { if (loadingDetail.value === row.id) loadingDetail.value = undefined }
}

onMounted(async () => {
  apis.value = await request<Api[]>('/admin/apis')
  await load()
})
</script>

<template>
  <div class="page-head">
    <h2>调用日志</h2>
  </div>
  <div class="toolbar">
    <el-select v-model="filter.apiId" clearable placeholder="全部 API" style="width: 200px">
      <el-option v-for="api in apis" :key="api.id" :label="api.name" :value="api.id!" />
    </el-select>
    <el-select v-model="filter.ok" clearable placeholder="全部结果" style="width: 130px">
      <el-option label="成功" :value="true" /><el-option label="失败" :value="false" />
    </el-select>
    <el-select v-model="filter.origin" clearable placeholder="全部来源" style="width: 150px">
      <el-option label="正式调用" value="CALL" /><el-option label="管理页面测试" value="TEST" />
    </el-select>
    <el-date-picker v-model="filter.range" type="datetimerange" start-placeholder="开始时间" end-placeholder="结束时间" />
    <el-button type="primary" :loading="loading" @click="load()"><UiIcon v-if="!loading" name="search" />查询</el-button><el-button @click="filter.apiId = undefined; filter.ok = undefined; filter.origin = undefined; filter.range = null; load()"><UiIcon name="refresh" />重置</el-button>
  </div>
  <el-card shadow="never" v-loading="loading">
    <el-table :data="items" empty-text="当前条件下没有调用记录">
      <el-table-column label="时间" min-width="165"><template #default="{ row }">{{ formatTime(row.at) }}</template></el-table-column>
      <el-table-column label="API" min-width="130"><template #default="{ row }">{{ row.apiName || apiName(row.apiId) }}<div v-if="row.testBy" class="muted"><el-tag size="small" type="warning">管理页面测试</el-tag> {{ row.testBy }}</div></template></el-table-column>
      <el-table-column label="请求" width="90"><template #default="{ row }"><span v-if="row.method" class="method-badge">{{ row.method }}</span><span v-else class="muted" title="旧日志未记录请求方法">—</span></template></el-table-column>
      <el-table-column label="模式" width="145"><template #default="{ row }">{{ MODE_LABELS[row.mode as Api['mode']] || row.mode }}</template></el-table-column>
      <el-table-column prop="elapsedMs" label="耗时 (ms)" width="100" />
      <el-table-column prop="rowCount" label="行数" width="80" />
      <el-table-column label="结果" width="80">
        <template #default="{ row }">
          <button v-if="!row.ok" class="log-failure" type="button" aria-label="查看失败详情"
                  :title="row.error || '未记录具体错误，点击查看详情'" @click="inspect(row)"><el-tag type="danger">失败</el-tag></button>
          <el-tag v-else type="success">成功</el-tag>
          <div v-if="row.status" class="muted">HTTP {{ row.status }}</div>
        </template>
      </el-table-column>
      <el-table-column prop="requestId" label="Request ID" min-width="150" show-overflow-tooltip />
      <el-table-column label="调用详情" width="110" fixed="right"><template #default="{ row }">
        <el-button link type="primary" :loading="loadingDetail === row.id" @click="inspect(row)">查看详情</el-button>
        <div v-if="row.requestExpired && !row.hasRequest" class="muted">详情已过期</div>
      </template></el-table-column>
    </el-table>
    <div v-if="nextBefore" style="text-align: center; margin-top: 12px"><el-button :loading="loading" @click="load(true)">加载更多</el-button></div>
  </el-card>
  <el-dialog v-model="showDetail" title="调用详情" width="min(960px, 94vw)" class="call-detail">
    <template v-if="detail && detailRow">
      <div class="call-status"><el-tag :type="detailRow.ok ? 'success' : 'danger'">{{ detailRow.ok ? '调用成功' : '调用失败' }}</el-tag>
        <span v-if="detail.request?.status || detailRow.status">HTTP {{ detail.request?.status || detailRow.status }} {{ detail.request?.statusText }}</span>
        <span>总耗时 {{ detailRow.elapsedMs }} ms</span><span v-if="detailRow.mode !== 'XINGCHEN'">返回 {{ detailRow.rowCount }} 行</span>
      </div>
      <dl class="call-facts">
        <div><dt>接口名称</dt><dd>{{ detail.request?.api?.name || apiName(detailRow.apiId) }}<span v-if="detail.request?.api?.id || detailRow.apiId"> · #{{ detail.request?.api?.id || detailRow.apiId }}</span></dd></div>
        <div><dt>调用时间</dt><dd>{{ formatTime(detailRow.at) }}</dd></div>
        <div v-if="detailRow.testBy"><dt>来源</dt><dd>管理页面测试 · 操作账号 {{ detailRow.testBy }}</dd></div>
        <div v-if="detail.request?.api"><dt>接口编码 / 版本</dt><dd>{{ detail.request.api.code || '（未保存）' }} · v{{ detail.request.api.version }}</dd></div>
        <div><dt>数据模式</dt><dd>{{ MODE_LABELS[detailRow.mode as Api['mode']] || detailRow.mode || '未匹配接口' }}</dd></div>
        <div><dt>来源 IP</dt><dd>{{ detail.request?.clientAddress && detail.request.clientAddress !== 'unknown' ? detail.request.clientAddress : '未记录' }}</dd></div>
        <div v-if="detail.request?.api"><dt>访问方式</dt><dd>{{ authLabels[detail.request.api.auth] }}</dd></div>
        <div class="full-width"><dt>Request ID</dt><dd><code>{{ detailRow.requestId }}</code></dd></div>
      </dl>
      <h4>请求地址<span v-if="detail.request?.urlTruncated" class="muted"> · 地址较长，已截断</span></h4>
      <pre class="result request-address"><span v-if="detail.request?.method || detailRow.method" class="method-badge">{{ detail.request?.method || detailRow.method }}</span>{{ detail.request?.url || detail.request?.path || detailRow.path || '旧日志未记录请求地址' }}</pre>
      <p v-if="!detail.request?.url && (detail.request?.path || detailRow.path)" class="muted">旧日志仅记录请求路径，未记录协议、主机和端口。</p>
      <el-alert v-if="detailRow.error" :title="detailRow.error" type="error" :closable="false" show-icon />
      <p v-if="detail.request?.errorStage" class="muted">失败阶段：{{ stages[detail.request.errorStage] }}</p>
      <div v-if="detail.request?.steps?.length" class="call-steps" aria-label="各处理阶段耗时">
        <div v-for="(step, index) in detail.request.steps" :key="index" :class="{ failed: !step.ok }"><span>{{ stages[step.stage] }}</span><strong>{{ step.elapsedMs }} ms</strong><small>{{ step.ok ? '完成' : '失败' }}</small></div>
      </div>
      <template v-if="detail.request?.queryTiming">
        <h4>查询耗时细分</h4>
        <p v-if="detail.request.queryTiming.joined" class="muted">与正在执行的相同请求合并，等待并共用了它的结果，本次没有单独查询数据库（Request ID <code>{{ detail.request.queryTiming.joined }}</code>）。</p>
        <div class="call-steps" aria-label="查询耗时细分">
          <div v-if="detail.request.queryTiming.slots"><span>租户并发名额</span><strong>{{ detail.request.queryTiming.slots.active }} / {{ detail.request.queryTiming.slots.limit }}</strong><small>申请时已占用</small></div>
          <div v-if="!detail.request.queryTiming.joined"><span>{{ detail.request.queryTiming.newConnection ? '建立数据库连接' : '等待数据源连接' }}</span><strong>{{ detail.request.queryTiming.acquireMs }} ms</strong>
            <small v-if="detail.request.queryTiming.pool">连接池 {{ detail.request.queryTiming.pool.total - detail.request.queryTiming.pool.idle }}/{{ detail.request.queryTiming.pool.max }} 在用 · {{ detail.request.queryTiming.pool.waiting }} 排队</small></div>
          <div v-if="!detail.request.queryTiming.joined"><span>执行 SQL</span><strong>{{ detail.request.queryTiming.executeMs }} ms</strong><small>至返回首批数据</small></div>
          <div v-if="!detail.request.queryTiming.joined"><span>读取结果</span><strong>{{ detail.request.queryTiming.readMs }} ms</strong><small>其余数据</small></div>
          <div v-if="!detail.request.queryTiming.joined"><span>数据转换</span><strong>{{ detail.request.queryTiming.convertMs }} ms</strong><small>DataBridge 处理</small></div>
          <div><span>序列化</span><strong>{{ detail.request.queryTiming.serializeMs }} ms</strong><small>生成响应</small></div>
        </div>
        <p class="muted">响应发送到网络的时间不在其中：日志在响应交给网络时写入。</p>
      </template>
      <el-tabs v-model="detailTab">
        <el-tab-pane label="请求与结果" name="request">
          <template v-if="detail.request">
            <h4>查询参数（URL）<span v-if="detail.request.queryTruncated" class="muted"> · 内容较长，已截断</span></h4>
            <pre class="result">{{ detail.request.query }}</pre>
            <template v-if="!['GET', 'HEAD'].includes(detail.request.method)">
              <h4>请求体（JSON）<span v-if="detail.request.bodyTruncated" class="muted"> · 内容较长，已截断</span></h4>
              <p v-if="detail.request.bodyNote" class="muted">{{ detail.request.bodyNote }}</p>
              <pre v-if="detail.request.body !== null" class="result">{{ detail.request.body || '空请求体' }}</pre>
            </template>
            <h4>请求 Header</h4>
              <p v-if="detail.request.headersTruncated" class="muted">内容较长，已截断</p>
              <pre class="result">{{ detail.request.headers }}</pre>
            <template v-if="detail.request.parameters !== undefined">
              <h4>业务参数<span v-if="detail.request.parametersTruncated" class="muted"> · 内容较长，已截断</span></h4>
              <p v-if="detail.request.pagination" class="muted">分页：第 {{ detail.request.pagination.page }} 页 · 每页 {{ detail.request.pagination.pageSize }} 条</p>
              <pre class="result">{{ detail.request.parameters }}</pre>
            </template>
            <h4>响应信息</h4>
            <p class="muted">HTTP {{ detail.request.status }} {{ detail.request.statusText }}<span v-if="detail.request.responseType"> · {{ detail.request.responseType }}</span><span v-if="detail.request.responseBytes !== undefined"> · {{ bytes(detail.request.responseBytes) }}</span></p>
            <h4>响应 Header<span v-if="detail.request.responseHeadersTruncated" class="muted"> · 内容较长，已截断</span></h4>
            <pre v-if="detail.request.responseHeaders !== undefined" class="result">{{ detail.request.responseHeaders }}</pre>
            <p v-else class="muted">旧日志未记录响应 Header。</p>
            <h4>响应正文预览<span v-if="detail.request.responseBodyTruncated" class="muted"> · 内容较长，已截断</span></h4>
            <pre v-if="detail.request.responseBody != null" class="result response-body">{{ detail.request.responseBody || '空响应体' }}</pre>
            <p v-else class="muted">{{ detail.request.responseBodyNote || '旧日志未记录响应正文。' }}</p>
            <dl v-if="detail.request.stream" class="call-facts">
              <div><dt>接收字节</dt><dd>{{ bytes(detail.request.stream.bytes) }}</dd></div><div><dt>已识别事件</dt><dd>{{ detail.request.stream.events }}</dd></div>
              <div><dt>最后事件</dt><dd>{{ detail.request.stream.lastEvent || '未收到事件' }}</dd></div><div><dt>结束状态</dt><dd>{{ detailRow.ok ? '正常结束' : '异常结束，原因见上方' }}</dd></div>
            </dl>
            <el-collapse v-if="detail.request.api"><el-collapse-item title="调用时的接口配置" name="configuration">
              <dl class="call-facts">
                <div class="full-width"><dt>配置路径</dt><dd>{{ detail.request.api.method }} {{ detail.request.api.path }}</dd></div>
                <div><dt>超时上限</dt><dd>{{ detail.request.api.timeoutSeconds }} 秒</dd></div>
                <div v-if="detail.request.api.mode !== 'XINGCHEN'"><dt>最大行数</dt><dd>{{ detail.request.api.maxRows }}</dd></div>
                <div v-if="detail.request.api.datasourceId"><dt>数据源 ID</dt><dd>#{{ detail.request.api.datasourceId }}</dd></div>
                <div v-if="detail.request.api.authConnectionId"><dt>身份服务</dt><dd>{{ detail.request.api.authConnectionName }} · #{{ detail.request.api.authConnectionId }}</dd></div>
                <div v-if="detail.request.api.xingchenConnectionId"><dt>星辰连接</dt><dd>{{ detail.request.api.xingchenConnectionName }} · #{{ detail.request.api.xingchenConnectionId }}</dd></div>
                <div v-if="detail.request.api.syncAt"><dt>快照同步时间</dt><dd>{{ formatTime(detail.request.api.syncAt) }}</dd></div>
              </dl>
            </el-collapse-item></el-collapse>
            <p class="muted">请求地址、参数、Header 和正文各保留最多 8 KiB 的预览。SSE 流内失败时 HTTP 状态仍可能为 200，请结合调用结果和结束状态判断。</p>
          </template>
          <el-alert v-else-if="detail.requestError" type="error" :closable="false" show-icon :title="`${detail.requestError}，只影响这一条日志的详情`" />
          <el-empty v-else-if="detail.requestExpired" description="详情已超过保留期限，已按「日志与存储」设置删除；调用记录本身仍然保留" />
          <el-empty v-else description="这次调用没有记录请求详情（旧日志或未匹配接口的调用不记录）" />
        </el-tab-pane>
        <el-tab-pane v-if="detail.request?.sql" label="SQL" name="sql">
          <h4>执行的 SQL</h4>
          <el-alert v-if="detail.request.sql.hidden" title="SQL 原文和数据库错误信息可能含业务数据，只有租户管理员可以查看。" type="info" :closable="false" />
          <pre v-else class="result">{{ detail.request.sql.text ?? '请求中没有 SQL' }}</pre>
          <dl class="call-facts">
            <div><dt>工号</dt><dd>{{ detail.request.sql.staffNo || '—' }}</dd></div>
            <div><dt>maxRows</dt><dd>{{ detail.request.sql.maxRows ?? '—' }}</dd></div>
            <div><dt>排队</dt><dd>{{ detail.request.sql.queuedMs === null ? '未进入执行' : `${detail.request.sql.queuedMs} ms` }}</dd></div>
            <div><dt>数据库执行</dt><dd>{{ detail.request.sql.executionMs === null ? '—' : `${detail.request.sql.executionMs} ms` }}</dd></div>
            <div><dt>结果列</dt><dd>{{ detail.request.sql.columns?.join('、') || '—' }}</dd></div>
            <div><dt>结果截断</dt><dd>{{ detail.request.sql.truncated === null ? '—' : !detail.request.sql.truncated ? '否' : detail.request.sql.truncatedBy === 'bytes' ? '是，超过结果大小上限' : '是，达到 maxRows' }}</dd></div>
            <div v-if="detail.request.sql.bytes != null"><dt>结果大小</dt><dd>{{ bytes(detail.request.sql.bytes) }}</dd></div>
            <div v-if="detail.request.sql.sqlstate"><dt>SQLSTATE</dt><dd><code>{{ detail.request.sql.sqlstate }}</code><span v-if="detail.request.sql.position"> · 第 {{ detail.request.sql.position }} 个字符</span></dd></div>
            <div v-if="detail.request.sql.message" class="full-width"><dt>数据库错误</dt><dd>{{ detail.request.sql.message }}</dd></div>
          </dl>
          <p class="muted">自助 SQL 不记录结果数据，也不记录数据库错误的 DETAIL 和 HINT：它们可能来自权限比日志查看者更大的数据库账号。</p>
        </el-tab-pane>
        <el-tab-pane label="权限检查" name="authorization"><template v-if="detail.request?.authorization"><el-alert :type="detail.request.authorization.allowed ? 'success' : 'warning'" :title="detail.request.authorization.reason" :closable="false" /><dl class="call-facts"><div><dt>工号</dt><dd>{{ detail.request.authorization.staffNo || '—' }}</dd></div><template v-if="detail.request.authorization.ruleSet"><div><dt>授权规则集</dt><dd>「{{ detail.request.authorization.ruleSet.name }}」第 {{ detail.request.authorization.ruleSet.version }} 版 <el-button link type="primary" :loading="ruleSetBusy" @click="showRuleSet">查看当时授权规则</el-button></dd></div><div><dt>命中规则</dt><dd>{{ detail.request.authorization.rule ? `${detail.request.authorization.ruleSource === 'API' ? '接口自定义规则' : '规则集'} · ${detail.request.authorization.rule}` : '—' }}</dd></div></template><div v-else><dt>命中规则</dt><dd>{{ decidingRule(detail.request.authorization) }}</dd></div><div><dt>目录版本</dt><dd>{{ detail.request.authorization.directoryVersion }}</dd></div><div><dt>授权配置版本</dt><dd>{{ detail.request.authorization.policyVersion ?? '—' }}</dd></div></dl></template><el-empty v-else description="本次调用没有人员授权详情" /></el-tab-pane>
        <el-tab-pane label="身份验证" name="auth">
          <ExternalAuthTrace v-if="detail.externalAuth" :trace="detail.externalAuth" />
          <el-alert v-else-if="detail.externalAuthError" type="error" :closable="false" show-icon :title="`${detail.externalAuthError}，只影响这一条日志的详情`" />
          <el-empty v-else-if="detail.authExpired" description="身份验证详情已超过保留期限，已按「日志与存储」设置删除" />
          <el-empty v-else description="本次调用没有外部身份验证详情" />
        </el-tab-pane>
      </el-tabs>
    </template>
  </el-dialog>
  <el-dialog :model-value="!!ruleSetView" title="调用时的授权规则" width="720px" append-to-body @close="ruleSetView = undefined">
    <el-alert v-if="ruleSetView?.missing" type="error" :closable="false" show-icon :title="ruleSetView.missing" />
    <template v-else-if="ruleSetView?.version">
      <el-alert type="info" :closable="false" class="rule-set-note" :title="`规则集「${ruleSetView.version.name}」第 ${ruleSetView.version.version} 版 · ${RULE_SET_ACTIONS[ruleSetView.version.action]}于 ${formatTime(ruleSetView.version.changedAt)}${ruleSetView.version.changedBy ? ' · ' + ruleSetView.version.changedBy : ''}。这是该次调用实际使用的版本，与规则集当前内容无关。`" />
      <p v-if="detail?.request?.authorization?.ruleSource === 'API'" class="muted">这次调用命中的是接口自定义规则（{{ detail.request.authorization.rule }}），不在下面的规则集中。</p>
      <p v-if="ruleSetView.version.description" class="muted">{{ ruleSetView.version.description }}</p>
      <RuleList :rules="ruleSetView.version" />
    </template>
  </el-dialog>
</template>

<style scoped>
.log-failure { border: 0; padding: 0; background: transparent; vertical-align: middle; cursor: pointer; }
.call-detail pre.result { white-space: pre-wrap; overflow-wrap: anywhere; }
.call-detail h4 { margin-bottom: 8px; }
:global(.call-detail .el-dialog__body) { max-height: 72vh; overflow-y: auto; }
.call-status { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 13px; }
.call-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 20px; margin: 18px 0; font-size: 12px; }
.call-facts > div { min-width: 0; }
.call-facts .full-width { grid-column: 1 / -1; }
.call-facts dt { color: var(--muted); margin-bottom: 5px; }
.call-facts dd { margin: 0; overflow-wrap: anywhere; line-height: 1.7; }
.call-steps { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0; }
.call-steps > div { display: grid; gap: 5px; border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; min-width: 110px; font-size: 11px; }
.call-steps strong { font-size: 13px; font-weight: 550; }
.call-steps small { color: var(--muted); }
.call-steps .failed { border-color: var(--el-color-danger-light-5); color: var(--el-color-danger); background: var(--el-color-danger-light-9); }
@media (max-width: 600px) {
  .call-facts { grid-template-columns: 1fr; }
  .call-status { gap: 8px; font-size: 12px; }
  .call-steps > div { min-width: 0; flex: 1 0 40%; }
}
.rule-set-note { margin-bottom: 12px; }
</style>
