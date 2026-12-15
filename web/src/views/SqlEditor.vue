<script setup lang="ts">
// A PostgreSQL editor on CodeMirror 6. Pages load it on demand (defineAsyncComponent), so the editor and the
// formatter are separate chunks that other pages never fetch; everything is bundled, nothing comes from a CDN.
import { ElMessage } from 'element-plus'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Compartment, EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { PostgreSQL, sql } from '@codemirror/lang-sql'
import { copyText } from '../clipboard.ts'
import { formatSql } from '../sql-format.ts'

const model = defineModel<string | null>({ default: '' })
const props = defineProps<{ placeholder?: string; readonly?: boolean; height?: number; runLabel?: string }>()
// run: Ctrl/Cmd + Enter, for the page's test.
const emit = defineEmits<{ blur: []; run: [] }>()

const host = ref<HTMLDivElement>()
const expanded = ref(false)
const formatting = ref(false)
const editable = new Compartment()
let view: EditorView | undefined

const access = (readonly: boolean) => [EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)]

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: model.value ?? '',
      extensions: [
        lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(), history(),
        indentOnInput(), bracketMatching(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        sql({ dialect: PostgreSQL }), placeholder(props.placeholder ?? ''), EditorView.lineWrapping,
        keymap.of([
          { key: 'Mod-Enter', run: () => { emit('run'); return true } },
          { key: 'Escape', run: () => { if (!expanded.value) return false; expanded.value = false; return true } },
          ...defaultKeymap, ...historyKeymap, indentWithTab,
        ]),
        editable.of(access(!!props.readonly)),
        EditorView.updateListener.of(update => { if (update.docChanged) model.value = update.state.doc.toString() }),
        EditorView.domEventHandlers({ blur: () => { emit('blur') } }),
      ],
    }),
  })
})
onBeforeUnmount(() => view?.destroy())

// Changes from outside (reloading the API, inserting a parameter) replace the text.
watch(model, value => {
  if (view && (value ?? '') !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value ?? '' } })
})
watch(() => props.readonly, readonly => view?.dispatch({ effects: editable.reconfigure(access(!!readonly)) }))
watch(expanded, () => requestAnimationFrame(() => view?.focus()))

/** Puts text at the cursor, apart from a word right before it, which it would otherwise run into. */
function insert(text: string) {
  if (!view) return
  const { from, to } = view.state.selection.main
  const before = view.state.sliceDoc(Math.max(0, from - 1), from)
  const content = (/[A-Za-z0-9_]/.test(before) ? ' ' : '') + text
  view.dispatch({ changes: { from, to, insert: content }, selection: { anchor: from + content.length }, scrollIntoView: true })
  view.focus()
}
defineExpose({ insert })

async function format() {
  if (!view || formatting.value) return
  formatting.value = true
  // The formatter may still be loading: text typed meanwhile must not be replaced by the layout of what was there
  // before. Documents are immutable, so any edit gives a new one.
  const before = view.state.doc
  try {
    const result = await formatSql(before.toString())
    if (!view || view.state.doc !== before) return ElMessage.info('SQL 在格式化期间被修改，已保留最新内容，未应用格式化')
    if ('error' in result) return ElMessage.warning(result.error)
    view.dispatch({ changes: { from: 0, to: before.length, insert: result.text } })
  } finally {
    formatting.value = false
  }
}
async function copy() {
  if (await copyText(view?.state.doc.toString() ?? '')) ElMessage.success('已复制 SQL')
  else ElMessage.warning('浏览器不允许复制，请手动选择文本复制')
}
</script>

<template>
  <div class="sql-editor" :class="{ expanded }">
    <div v-if="expanded" class="sql-editor-backdrop" @click="expanded = false" />
    <div class="sql-editor-frame">
      <div class="sql-editor-toolbar">
        <span v-if="runLabel" class="muted">Ctrl + Enter {{ runLabel }}</span>
        <span class="spacer" />
        <el-button v-if="!readonly" link size="small" :loading="formatting" @click="format">格式化 SQL</el-button>
        <el-button link size="small" @click="copy">复制 SQL</el-button>
        <el-button link size="small" @click="expanded = !expanded">{{ expanded ? '收起（Esc）' : '展开编辑' }}</el-button>
      </div>
      <div ref="host" class="sql-editor-body" :style="expanded ? undefined : { height: `${height ?? 180}px` }" />
    </div>
  </div>
</template>

<style scoped>
.sql-editor { width: 100%; }
.sql-editor-frame { border: 1px solid var(--el-border-color); border-radius: var(--el-border-radius-base); background: #fff; overflow: hidden; }
.sql-editor-frame:focus-within { border-color: var(--el-color-primary); }
.sql-editor-toolbar { display: flex; align-items: center; gap: 4px; padding: 2px 10px; border-bottom: 1px solid var(--el-border-color-lighter); background: #fafbfe; font-size: 12px; min-height: 30px; }
.sql-editor-toolbar .spacer { flex: 1; }
/* Drag the bottom right corner to change the height. */
.sql-editor-body { resize: vertical; overflow: hidden; min-height: 96px; max-height: 80vh; }
.sql-editor-body :deep(.cm-editor) { height: 100%; font-size: 13px; }
.sql-editor-body :deep(.cm-editor.cm-focused) { outline: none; }
.sql-editor-body :deep(.cm-scroller) { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; line-height: 1.6; }
.sql-editor-body :deep(.cm-gutters) { background: #fafbfe; border-right: 1px solid var(--el-border-color-lighter); color: #a0a8b8; }
.sql-editor.expanded .sql-editor-frame { position: fixed; inset: 5vh 5vw; z-index: 2100; display: flex; flex-direction: column; box-shadow: 0 12px 48px rgba(15, 23, 42, .25); }
.sql-editor.expanded .sql-editor-body { flex: 1; resize: none; max-height: none; }
.sql-editor-backdrop { position: fixed; inset: 0; z-index: 2099; background: rgba(15, 23, 42, .35); }
</style>
