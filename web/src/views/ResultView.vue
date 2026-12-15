<script setup lang="ts">
// A query result as a table or as JSON. The rows come as the exact JSON the API returns (rowsJson), so big integers
// and decimals such as 1.50 are shown with every digit; NULL, an empty string and 0 look different.
import { ElMessage } from 'element-plus'
import { computed, ref, watch } from 'vue'
import { copyText } from '../clipboard.ts'
import { ExactNumber, ExactObject, parseExact, plainText, stringifyExact, type ExactValue } from '../exact-json.ts'

const props = defineProps<{ rowsJson: string; columns?: { name: string; type?: string }[] }>()

const PAGE_SIZE = 100
const JSON_ROWS = 500
const view = ref<'table' | 'json'>('table')
const page = ref(1)

const data = computed(() => {
  try { return parseExact(props.rowsJson) } catch { return null }
})
// Columns: as given (SQL APIs, which may repeat names), else the keys of the rows in order of appearance.
const table = computed(() => {
  const rows = data.value
  if (!Array.isArray(rows)) return null
  if (props.columns) {
    if (!rows.every(Array.isArray)) return null
    return { columns: props.columns, rows: rows as ExactValue[][] }
  }
  if (!rows.every(row => row instanceof ExactObject)) return null
  const names: string[] = []
  for (const row of rows as ExactObject[]) for (const [key] of row.entries) if (!names.includes(key)) names.push(key)
  return {
    columns: names.map(name => ({ name, type: undefined as string | undefined })),
    rows: (rows as ExactObject[]).map(row => { const values = new Map(row.entries); return names.map(name => values.has(name) ? values.get(name)! : undefined) }),
  }
})
watch(table, () => { page.value = 1; if (!table.value) view.value = 'json' }, { immediate: true })
const pageRows = computed(() => table.value?.rows.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE) ?? [])

// The JSON view lays out at most JSON_ROWS rows, which keeps a large result from holding up the page; copying
// takes all of them.
const jsonText = computed(() => {
  if (view.value !== 'json' || data.value === null) return props.rowsJson
  const value = Array.isArray(data.value) && data.value.length > JSON_ROWS ? data.value.slice(0, JSON_ROWS) : data.value
  return stringifyExact(value, 2)
})
const jsonCut = computed(() => Array.isArray(data.value) && data.value.length > JSON_ROWS)

type Cell = { text: string; kind: 'null' | 'empty' | 'number' | 'boolean' | 'json' | 'text' | 'missing' }
function cell(value: ExactValue | undefined): Cell {
  if (value === undefined) return { text: '', kind: 'missing' }
  if (value === null) return { text: 'NULL', kind: 'null' }
  if (value === '') return { text: '""', kind: 'empty' }
  if (value instanceof ExactNumber) return { text: value.raw, kind: 'number' }
  if (typeof value === 'boolean') return { text: String(value), kind: 'boolean' }
  if (typeof value === 'string') return { text: value, kind: 'text' }
  return { text: stringifyExact(value), kind: 'json' }
}

async function copy(text: string, what: string) {
  if (await copyText(text)) ElMessage.success(`已复制${what}`)
  else ElMessage.warning('浏览器不允许复制，请手动选择文本复制')
}
function copyCell(row: ExactValue[], index: number) {
  const value = row[index]
  if (value !== undefined) copy(value === null ? 'NULL' : plainText(value), '单元格')
}
const copyJson = () => copy(data.value === null ? props.rowsJson : stringifyExact(data.value, 2), ' JSON')
</script>

<template>
  <div class="result-view">
    <div class="result-view-toolbar">
      <el-radio-group v-model="view" size="small">
        <el-radio-button value="table" :disabled="!table">表格</el-radio-button>
        <el-radio-button value="json">JSON</el-radio-button>
      </el-radio-group>
      <span v-if="view === 'table' && table" class="muted">双击单元格复制</span>
      <span class="spacer" />
      <el-button link type="primary" size="small" @click="copyJson">复制 JSON</el-button>
    </div>
    <template v-if="view === 'table' && table">
      <el-table :data="pageRows" border size="small" max-height="440" class="result-table" empty-text="没有数据"
        @cell-dblclick="(row: ExactValue[], column: { no: number }) => copyCell(row, column.no)">
        <el-table-column v-for="(column, index) in table.columns" :key="index" min-width="140" :resizable="true">
          <template #header><span :title="column.name">{{ column.name }}</span><span v-if="column.type" class="muted column-type">{{ column.type }}</span></template>
          <template #default="{ row }"><span :class="['cell', `cell-${cell(row[index]).kind}`]" :title="cell(row[index]).text">{{ cell(row[index]).text }}</span></template>
        </el-table-column>
      </el-table>
      <el-pagination v-if="table.rows.length > PAGE_SIZE" v-model:current-page="page" small layout="total, prev, pager, next" :page-size="PAGE_SIZE" :total="table.rows.length" class="result-pages" />
    </template>
    <template v-else>
      <pre class="result">{{ jsonText }}</pre>
      <p v-if="jsonCut" class="muted">这里只显示前 {{ JSON_ROWS }} 行，「复制 JSON」包含全部结果。</p>
    </template>
  </div>
</template>

<style scoped>
.result-view { margin-top: 12px; }
.result-view-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; font-size: 12px; }
.result-view-toolbar .spacer { flex: 1; }
.column-type { margin-left: 6px; font-weight: 400; font-size: 11px; }
.cell { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cell-null, .cell-empty, .cell-missing { color: #a0a8b8; font-style: italic; }
.cell-number, .cell-boolean, .cell-json { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.cell-number { color: #1d4ed8; }
.cell-boolean { color: #7c3aed; }
.result-pages { margin-top: 8px; justify-content: flex-end; }
</style>
