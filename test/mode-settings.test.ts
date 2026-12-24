import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeMode, type ModeSettings } from '../web/src/mode-settings.ts'

const form = () => ({ mode: 'REALTIME' as 'REALTIME' | 'SNAPSHOT' | 'MANUAL' | 'XINGCHEN' | 'SQL', auth: 'API_KEY' as const, method: 'GET' as const,
  timeoutSeconds: 90, maxRows: 50_000, params: [{ name: 'id', type: 'integer' as const, required: true }] })

test('looking at another data mode and coming back changes nothing', () => {
  for (const mode of ['SQL', 'XINGCHEN', 'SNAPSHOT', 'MANUAL'] as const) {
    const edited = form() as Parameters<typeof changeMode>[0], left: ModeSettings = new Map()
    changeMode(edited, mode, left)
    changeMode(edited, 'REALTIME', left)
    assert.deepEqual(edited, form(), mode)
  }
})

test('a mode opened for the first time gets the settings it needs, and keeps what was changed in it', () => {
  const edited = form() as Parameters<typeof changeMode>[0], left: ModeSettings = new Map()
  changeMode(edited, 'SQL', left)
  assert.deepEqual([edited.auth, edited.method, edited.timeoutSeconds, edited.maxRows], ['EXTERNAL', 'POST', 60, 1000])
  edited.maxRows = 500
  edited.params.push({ name: 'x', type: 'string', required: false } as never)
  changeMode(edited, 'REALTIME', left)
  assert.deepEqual(edited, form(), 'what is changed in one mode does not reach the other')
  changeMode(edited, 'SQL', left)
  assert.equal(edited.maxRows, 500)
  changeMode(edited, 'SQL', left)
  assert.equal(edited.maxRows, 500, 'the same mode again changes nothing')
})
