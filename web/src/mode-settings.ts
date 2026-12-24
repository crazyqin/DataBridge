// Free of browser-side imports, so that tests can check it.
type Mode = 'REALTIME' | 'SNAPSHOT' | 'MANUAL' | 'XINGCHEN' | 'SQL'
/** The settings a data mode has limits or defaults of its own for. */
interface Settings {
  auth: 'API_KEY' | 'PUBLIC' | 'EXTERNAL'; method: 'GET' | 'POST'; timeoutSeconds: number; maxRows: number
  params: { name: string; type: string; required?: boolean }[]
}
export type ModeSettings = Map<Mode, Settings>

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/**
 * Changes the form to another data mode with the settings that mode needs. left keeps the settings of each mode the
 * form was in, so looking at another mode and coming back changes nothing.
 */
export function changeMode(form: Settings & { mode: Mode }, mode: Mode, left: ModeSettings) {
  if (form.mode === mode) return
  const { auth, method, timeoutSeconds, maxRows, params } = form
  left.set(form.mode, copy({ auth, method, timeoutSeconds, maxRows, params }))
  const previous = form.mode
  form.mode = mode
  const before = left.get(mode)
  if (before) {
    Object.assign(form, copy(before))
    return
  }
  if (mode === 'SQL') {
    Object.assign(form, { auth: 'EXTERNAL', method: 'POST', timeoutSeconds: 60, maxRows: Math.min(form.maxRows, 1000) })
    return
  }
  if (previous === 'SQL') form.timeoutSeconds = Math.min(form.timeoutSeconds, 120)
  if (mode !== 'XINGCHEN') return
  Object.assign(form, { auth: 'EXTERNAL', method: 'POST', timeoutSeconds: 60 })
  if (!form.params.length) form.params = [{ name: 'q', type: 'string', required: true }, { name: 'conversation_id', type: 'string', required: false }]
}
