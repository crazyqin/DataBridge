import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accessProblem } from '../web/src/access-check.ts'

const rule = (values: Record<string, string[]> = {}) => ({ staffNos: [], departments: [], employmentUnified: [], employmentLocal: [], posts: [], ...values })
const bindings = [{ name: '_auth_staff_code', type: 'string' }, { name: '_auth_level', type: 'integer' }]
const api = (policy: object, auth = 'EXTERNAL', authConnectionId: number | null = 1) =>
  ({ auth, authConnectionId, accessPolicy: { enabled: true, staffBinding: '_auth_staff_code', allow: [rule({ staffNos: ['0001'] })], deny: [], ...policy } })
const target = (problem: ReturnType<typeof accessProblem>) => problem && [problem.target, problem.access ?? false]

// The editor checks access settings before a test, in this order, and opens the section that needs work.
test('access settings are complete only with an identity service, a text staff binding and filled allow rules', () => {
  assert.equal(accessProblem(api({}), bindings), null)
  assert.equal(accessProblem(api({}, 'API_KEY', null), bindings), null)
  assert.equal(accessProblem(api({}, 'PUBLIC', null), bindings), null)
  assert.equal(accessProblem(api({ enabled: false, allow: [] }), bindings), null)
  assert.deepEqual(target(accessProblem(api({}, 'EXTERNAL', null), bindings)), ['auth-connection', true])
  assert.deepEqual(target(accessProblem(api({ staffBinding: '' }), bindings)), ['staff-binding', true])
  assert.deepEqual(target(accessProblem(api({ staffBinding: '_auth_level' }), bindings)), ['staff-binding', true]) // not text
  assert.deepEqual(target(accessProblem(api({}), undefined)), ['staff-binding', true]) // services not loaded yet
  assert.deepEqual(target(accessProblem(api({ allow: [] }), bindings)), ['allow-rules', true])
  assert.match(accessProblem(api({ allow: [rule({ staffNos: ['0001'] }), rule()] }), bindings)!.message, /第 2 条允许规则/)
  assert.deepEqual(target(accessProblem(api({ deny: [rule()] }), bindings)), ['deny-rules', true])
  // Xingchen APIs take the staff binding from their own configuration, outside this section.
  assert.equal(accessProblem(api({ staffBinding: '' }), bindings, '_auth_staff_code'), null)
  assert.deepEqual(target(accessProblem(api({}), bindings, '')), ['staff-code', false])
})
