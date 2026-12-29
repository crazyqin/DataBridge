import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accessProblem, preferredStaffBinding } from '../web/src/access-check.ts'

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
  // A shared rule set has allow rules, so the API's own are optional beside it; those it has must be filled.
  assert.equal(accessProblem(api({ ruleSetId: 3, allow: [] }), bindings), null)
  assert.equal(accessProblem(api({ ruleSetId: 3, deny: [rule({ posts: ['会计'] })] }), bindings), null)
  assert.match(accessProblem(api({ ruleSetId: 3, allow: [rule()] }), bindings)!.message, /第 1 条允许规则/)
  assert.deepEqual(target(accessProblem(api({ ruleSetId: null, allow: [], deny: [rule({ posts: ['会计'] })] }), bindings)), ['allow-rules', true])
  // The caller's staff number mapping is needed without staff authorization too, for Xingchen and directory fields.
  assert.equal(accessProblem(api({ enabled: false, staffBinding: '' }), bindings), null)
  assert.deepEqual(target(accessProblem(api({ enabled: false, staffBinding: '' }), bindings, 'forwarding')), ['staff-binding', true])
  assert.match(accessProblem(api({ enabled: false, staffBinding: '' }), bindings, 'directory')!.message, /人员目录参数需要选择调用人工号映射/)
  assert.equal(accessProblem(api({ enabled: false, allow: [] }), bindings, 'directory'), null)
})

test('the caller\'s staff number mapping is preselected only when it is clearly the staff number', () => {
  assert.equal(preferredStaffBinding([{ name: '_auth_name', type: 'string' }, { name: '_auth_staff_code', type: 'string' }]), '_auth_staff_code')
  assert.equal(preferredStaffBinding([{ name: '_auth_name', type: 'string' }, { name: '_auth_emp_no', type: 'string' }]), '_auth_emp_no')
  // Not the first text field, and not when two look alike.
  assert.equal(preferredStaffBinding([{ name: '_auth_name', type: 'string' }, { name: '_auth_dept', type: 'string' }]), '')
  assert.equal(preferredStaffBinding([{ name: '_auth_staff_no', type: 'string' }, { name: '_auth_emp_id', type: 'string' }]), '')
  assert.equal(preferredStaffBinding([{ name: '_auth_staff_code', type: 'integer' }]), '')
})
