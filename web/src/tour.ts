import { reactive } from 'vue'
import { ElMessage } from 'element-plus'
import { request, session } from './api'
import { AGENT_STEP, assessEnvironment, HELLO_STEPS, type EnvironmentData, type EnvironmentItem } from './tour-logic.ts'

/**
 * The Hello product tour: where this user stands in it in the current tenant (kept on the server, per user and
 * tenant), whether its spotlight is showing, and which of its dialogs is open. The pages render their own steps;
 * App moves between pages when a step lives on another one.
 */

export type TourStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'PAUSED' | 'SKIPPED' | 'COMPLETED'
export type CenterView = 'welcome' | 'menu' | 'intro' | 'modes' | 'agent' | 'env' | 'done'
export interface Published { id: number; name: string; path: string; method: string; sample: string | null }

export const tour = reactive({
  /** The tenant the state below belongs to; empty until it has been read. */
  tenant: '',
  status: 'SKIPPED' as TourStatus,
  step: 0,
  apiId: null as number | null,
  /** The spotlight is showing the current step. */
  running: false,
  center: null as CenterView | null,
  published: null as Published | null,
  /** A short note next to the menu entry, after the tour is paused or completed. */
  note: '',
  /** The tour's API form is open, so its steps need no page change. */
  formOpen: false,
})

const TOUR = '/admin/tours/hello'
let navigate: (step: number) => void = () => {}
/** App moves to the page of a step: the overview, the API form or the API docs. */
export function onTourStep(handler: (step: number) => void) { navigate = handler }

export const tourStarted = () => tour.status === 'IN_PROGRESS' || tour.status === 'PAUSED'
export const stepTitle = (step: number) => step >= AGENT_STEP ? '交给 Agent 试一试' : HELLO_STEPS[Math.max(step, 1) - 1]

/** Reads the state for the current tenant. A tour left running (the page was closed) comes back paused. */
export async function loadTour() {
  const code = session.tenant?.code ?? ''
  Object.assign(tour, { tenant: '', running: false, center: null, published: null, note: '' })
  if (!code) return
  try {
    const state = await request<{ status: TourStatus; step: number; apiId: number | null }>(TOUR, { silent: true })
    if (session.tenant?.code !== code) return
    Object.assign(tour, { tenant: code, status: state.status, step: state.step, apiId: state.apiId })
    if (tour.status === 'IN_PROGRESS') await persist('PAUSED')
    // The welcome opens by itself once, for someone new to this tenant; platform administrators set tenants up for
    // others and start the tour themselves when they want it.
    if (tour.status === 'NOT_STARTED' && !session.account?.platformAdmin && session.tenant?.status === 'ACTIVE') tour.center = 'welcome'
  } catch {
    // No state, no welcome: the tour stays available from the menu.
    Object.assign(tour, { tenant: code, status: 'SKIPPED', step: 0, apiId: null })
  }
}

async function persist(status: TourStatus) {
  tour.status = status
  if (session.tenant?.status !== 'ACTIVE') return
  try {
    await request(TOUR, { method: 'PUT', body: { status, step: tour.step, apiId: tour.apiId }, silent: true })
  } catch {
    ElMessage.warning('指引进度未能保存，刷新页面后可能需要重新开始')
  }
}

export async function checkEnvironment(): Promise<EnvironmentItem[]> {
  const data: EnvironmentData = {}
  await Promise.allSettled([
    request<EnvironmentData['connections']>('/admin/connections', { silent: true }).then(value => { data.connections = value }),
    request<EnvironmentData['sources']>('/admin/datasources', { silent: true }).then(value => { data.sources = value }),
    request<EnvironmentData['directory']>('/admin/directory', { silent: true }).then(value => { data.directory = value }),
  ])
  return assessEnvironment(data, { admin: session.tenant?.role === 'ADMIN', platformAdmin: !!session.account?.platformAdmin })
}

/** Shows a step: saved as the place to come back to, and its page opened. */
export async function goToStep(step: number) {
  tour.step = step
  tour.running = true
  tour.center = null
  navigate(step)
  await persist('IN_PROGRESS')
}

/** Moves between steps on the same page. */
export async function setStep(step: number) {
  tour.step = step
  await persist('IN_PROGRESS')
}

/** From the first step, or from where it was left; restarting leaves earlier Hello APIs as they are. */
export function startTour(restart: boolean) {
  if (restart || !tourStarted()) {
    tour.apiId = null
    tour.published = null
    void goToStep(1)
  } else void goToStep(tour.step || 1)
}

export async function pauseTour() {
  tour.running = false
  tour.center = null
  tour.note = '随时可以从这里继续'
  await persist('PAUSED')
}

/** 稍后再说 on the welcome: it does not open by itself again. */
export async function skipTour() {
  tour.center = null
  if (tour.status === 'NOT_STARTED') await persist('SKIPPED')
}

export async function completeTour() {
  tour.running = false
  tour.center = null
  tour.note = '指引已完成，可从这里重新查看'
  await persist('COMPLETED')
}

/** The API form saved the tour's API as a draft, so another browser can continue with it. */
export async function rememberDraft(apiId: number) {
  tour.apiId = apiId
  await persist(tour.status)
}

/** The Hello API is enabled: the completion dialog comes next, then the API docs. */
export async function tourPublished(api: Published) {
  tour.published = api
  tour.apiId = api.id
  tour.step = AGENT_STEP
  tour.running = false
  tour.center = 'done'
  await persist('IN_PROGRESS')
}
