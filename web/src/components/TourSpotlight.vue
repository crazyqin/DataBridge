<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { placeCard, type Box, type Placement } from '../tour-logic.ts'

/**
 * A product tour step: the page is dimmed except the targets (elements with data-tour="…"), which keep working, and a
 * card beside them says what to do. The card moves with the targets as the page scrolls, resizes or changes. The mask
 * sits below Element Plus layers (z-index 2000 and up), so dropdowns, date pickers, dialogs and the expanded SQL
 * editor open above it. gutter keeps room on the right of the page for the card on wide enough screens.
 */
const props = withDefaults(defineProps<{
  targets: string[]; title: string; text?: string; label?: string; index?: number; total?: number
  primary?: string; primaryDisabled?: boolean; primaryLoading?: boolean; back?: boolean; later?: boolean; gutter?: boolean
}>(), { text: '', label: '新手指引', later: true, back: false, gutter: false })
const emit = defineEmits<{ primary: []; back: []; later: []; close: [] }>()

const PAD = 6
const holes = ref<Box[]>([])
const viewport = ref({ width: window.innerWidth, height: window.innerHeight })
const card = ref<HTMLElement>()
const placement = ref<Placement>({ side: 'dock', left: -9999, top: 0, arrow: null })
const nudged = ref(false)

const elements = () => props.targets.flatMap(name => Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${name}"]`)))
  .filter(element => element.getClientRects().length)
const pathOf = computed(() => {
  const { width, height } = viewport.value
  const rounded = ({ left, top, width: w, height: h }: Box, r = 10) =>
    `M${left + r} ${top}H${left + w - r}A${r} ${r} 0 0 1 ${left + w} ${top + r}V${top + h - r}A${r} ${r} 0 0 1 ${left + w - r} ${top + h}`
    + `H${left + r}A${r} ${r} 0 0 1 ${left} ${top + h - r}V${top + r}A${r} ${r} 0 0 1 ${left + r} ${top}Z`
  return `M0 0H${width}V${height}H0Z` + holes.value.map(box => rounded(box)).join('')
})

function measure() {
  viewport.value = { width: window.innerWidth, height: window.innerHeight }
  const next = elements().map(element => {
    const rect = element.getBoundingClientRect()
    return { left: rect.left - PAD, top: rect.top - PAD, width: rect.width + PAD * 2, height: rect.height + PAD * 2 }
  })
  if (JSON.stringify(next) !== JSON.stringify(holes.value)) holes.value = next
  const size = card.value ? { width: card.value.offsetWidth, height: card.value.offsetHeight } : { width: 340, height: 220 }
  // The card sits clear of all the targets together.
  const anchor = next.length ? next.reduce((all, box) => {
    const left = Math.min(all.left, box.left), top = Math.min(all.top, box.top)
    return { left, top, width: Math.max(all.left + all.width, box.left + box.width) - left, height: Math.max(all.top + all.height, box.top + box.height) - top }
  }) : undefined
  const place = anchor ? placeCard(anchor, size, viewport.value)
    : { side: 'dock' as const, left: (viewport.value.width - size.width) / 2, top: (viewport.value.height - size.height) / 2, arrow: null }
  if (JSON.stringify(place) !== JSON.stringify(placement.value)) placement.value = place
}

// Positions follow every frame: scrolling, resizing, zooming, rows added to a table, an editor growing.
let frame = 0
function loop() { measure(); frame = requestAnimationFrame(loop) }

/**
 * Brings the step's targets into view together, centred, or from their top when they are too tall to fit. It looks
 * again once the page has settled, since what a step shows (a test result, its diagnostics) may still be growing.
 */
let settle = 0
async function reveal() {
  await nextTick()
  scrollTo('smooth')
  clearTimeout(settle)
  settle = window.setTimeout(() => scrollTo('auto'), 450)
}
function scrollTo(behavior: ScrollBehavior) {
  const rects = elements().map(element => element.getBoundingClientRect())
  if (!rects.length) return
  const top = Math.min(...rects.map(rect => rect.top)), bottom = Math.max(...rects.map(rect => rect.bottom))
  if (top >= 12 && bottom <= window.innerHeight - 12) return
  const by = bottom - top > window.innerHeight - 24 ? top - 12 : (top + bottom) / 2 - window.innerHeight / 2
  window.scrollBy({ top: by, behavior })
}
watch(() => props.targets.join(','), reveal)

/** Clicking the dimmed page does nothing but draw the eye to the card. */
function nudge() {
  nudged.value = false
  void nextTick(() => { nudged.value = true })
}

// Esc leaves the tour, unless it was meant for a dropdown, a dialog or the expanded editor that is open.
function onKey(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  if (document.querySelector('.el-popper[aria-hidden="false"], .el-overlay:not([style*="display: none"]), .sql-editor.expanded')) return
  emit('close')
}

onMounted(() => {
  document.body.classList.add('tour-active')
  if (props.gutter) document.body.classList.add('tour-gutter')
  window.addEventListener('keydown', onKey)
  loop()
  void reveal()
})
onBeforeUnmount(() => {
  document.body.classList.remove('tour-active', 'tour-gutter')
  window.removeEventListener('keydown', onKey)
  cancelAnimationFrame(frame)
  clearTimeout(settle)
})
watch(() => props.gutter, value => document.body.classList.toggle('tour-gutter', value))

const arrowStyle = computed(() => {
  const { side, arrow } = placement.value
  if (arrow === null || side === 'dock') return { display: 'none' }
  return side === 'left' || side === 'right' ? { top: `${arrow}px` } : { left: `${arrow}px` }
})
</script>

<template>
  <Teleport to="body">
    <svg class="tour-mask" :width="viewport.width" :height="viewport.height" aria-hidden="true">
      <path :d="pathOf" fill-rule="evenodd" @click="nudge" />
    </svg>
    <div v-for="(box, index) in holes" :key="index" class="tour-ring" :style="{ left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` }" />
    <section ref="card" class="tour-card" :class="[`side-${placement.side}`, { nudged }]" role="dialog" aria-modal="false" :aria-label="title"
      :style="{ left: `${placement.left}px`, top: `${placement.top}px` }" @animationend="nudged = false">
      <span class="tour-arrow" :style="arrowStyle" />
      <header>
        <span class="tour-label">{{ label }}<template v-if="index && total"> · {{ index }} / {{ total }}</template></span>
        <button type="button" class="tour-close" aria-label="退出指引" @click="emit('close')">×</button>
      </header>
      <div v-if="index && total" class="tour-progress"><i v-for="n in total" :key="n" :class="{ done: n <= index }" /></div>
      <h3>{{ title }}</h3>
      <p v-if="text" class="tour-text"><template v-for="(part, i) in text.split('`')" :key="i"><code v-if="i % 2">{{ part }}</code><template v-else>{{ part }}</template></template></p>
      <slot />
      <footer>
        <button v-if="later" type="button" class="tour-later" @click="emit('later')">稍后继续</button>
        <span class="tour-actions">
          <el-button v-if="back" @click="emit('back')">上一步</el-button>
          <el-button v-if="primary" type="primary" :disabled="primaryDisabled" :loading="primaryLoading" @click="emit('primary')">{{ primary }}</el-button>
        </span>
      </footer>
    </section>
  </Teleport>
</template>

<style>
.tour-mask { position: fixed; inset: 0; z-index: 1990; pointer-events: none; }
.tour-mask path { fill: rgba(37, 49, 75, .46); pointer-events: auto; }
.tour-ring { position: fixed; z-index: 1991; pointer-events: none; border: 2px solid var(--accent); border-radius: 10px; box-shadow: 0 0 0 4px rgba(44, 99, 223, .16); transition: all .12s ease-out; }
.tour-card { position: fixed; z-index: 1998; width: 340px; max-width: calc(100vw - 24px); box-sizing: border-box; background: #fff; border-radius: 14px; padding: 18px 20px 16px; box-shadow: 0 18px 48px rgba(24, 39, 75, .22); color: var(--ink); }
.tour-card.nudged { animation: tour-nudge .4s ease-in-out; }
@keyframes tour-nudge { 25% { transform: translateX(-5px); } 75% { transform: translateX(5px); } }
.tour-card header { display: flex; justify-content: space-between; align-items: center; }
.tour-label { font-size: 12px; font-weight: 600; color: var(--accent); }
.tour-close { border: none; background: none; font-size: 20px; line-height: 1; color: var(--muted); cursor: pointer; padding: 0 2px; }
.tour-close:hover { color: var(--ink); }
.tour-progress { display: flex; gap: 4px; margin: 10px 0 2px; }
.tour-progress i { flex: 1; height: 3px; border-radius: 2px; background: #e6ebf4; }
.tour-progress i.done { background: var(--accent); }
.tour-card h3 { margin: 12px 0 6px; font-size: 16px; font-weight: 600; }
.tour-text { margin: 0 0 12px; font-size: 13px; line-height: 1.75; color: var(--secondary); }
.tour-text code { background: var(--soft); color: var(--accent); padding: 1px 5px; border-radius: 4px; font-size: 12px; overflow-wrap: anywhere; }
.tour-card footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 14px; }
.tour-later { border: none; background: none; padding: 0; color: var(--muted); font-size: 12px; cursor: pointer; }
.tour-later:hover { color: var(--accent); }
.tour-actions { display: flex; gap: 8px; margin-left: auto; }
.tour-actions .el-button + .el-button { margin-left: 0; }
.tour-arrow { position: absolute; width: 12px; height: 12px; background: #fff; transform: rotate(45deg); }
.side-right .tour-arrow { left: -6px; margin-top: -6px; }
.side-left .tour-arrow { right: -6px; margin-top: -6px; }
.side-bottom .tour-arrow { top: -6px; margin-left: -6px; }
.side-top .tour-arrow { bottom: -6px; margin-left: -6px; }
@media (min-width: 1000px) { body.tour-gutter .el-main { padding-right: 384px; } }
/* A floating save bar would cover the lit fields; during a tour it stays at the end of the form. */
body.tour-active .editor-footer { position: relative; bottom: auto; }
</style>
