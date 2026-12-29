import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copyRules, describeRule, diffRules, impactSummary, missingLines, previewPolicy, type Rule } from '../web/src/rule-sets.ts'

const rule = (values: Partial<Rule> = {}): Rule => ({ staffNos: [], departments: [], employmentUnified: [], employmentLocal: [], posts: [], ...values })

test('a preview sends the API\'s own rules as drafted and only names the set, so the server decides by its current rules', () => {
  const own = { allow: [rule({ staffNos: ['0001'] })], deny: [] }
  // Another editor may have changed the set since the page showed it.
  assert.deepEqual(previewPolicy(7, own), { enabled: true, staffBinding: '', ...own, ruleSetId: 7 })
  assert.deepEqual(previewPolicy(null, own), { enabled: true, staffBinding: '', ...own })
})

test('copied rules are independent of the set they came from', () => {
  const set = { id: 1, name: '运营部', allow: [rule({ departments: [{ path: ['甲公司', '运营部'], descendants: true }], posts: ['营业员'] })], deny: [rule({ staffNos: ['0002'] })] }
  const copy = copyRules(set)
  assert.deepEqual(copy, { allow: set.allow, deny: set.deny })
  assert.equal(Object.hasOwn(copy, 'name'), false)
  copy.allow[0].posts.push('会计')
  copy.allow[0].departments[0].descendants = false
  copy.deny.pop()
  assert.deepEqual(set.allow[0].posts, ['营业员'])
  assert.equal(set.allow[0].departments[0].descendants, true)
  assert.equal(set.deny.length, 1)
})

test('the impact of a change is counted by mode, in a fixed order, with the self-service SQL APIs named', () => {
  const summary = impactSummary([
    { id: 1, name: '订单', mode: 'REALTIME', enabled: true }, { id: 2, name: '库存', mode: 'SNAPSHOT', enabled: false },
    { id: 3, name: '订单 2', mode: 'REALTIME', enabled: true }, { id: 4, name: '分析', mode: 'SQL', enabled: true },
  ])
  assert.equal(summary.total, 4); assert.equal(summary.enabled, 3)
  assert.deepEqual(summary.byMode.map(item => [item.mode, item.count]), [['REALTIME', 2], ['SNAPSHOT', 1], ['MANUAL', 0], ['XINGCHEN', 0], ['SQL', 1]])
  assert.deepEqual(summary.sql.map(api => api.name), ['分析'])
  assert.deepEqual(impactSummary([]).sql, [])
})

test('version differences show rules added, removed and changed, and within them the conditions added and removed', () => {
  const before = { allow: [rule({ staffNos: ['0001'] }), rule({ posts: ['营业员'], employmentUnified: ['合同制'] }), rule({ posts: ['会计'] })], deny: [rule({ employmentUnified: ['外包制'] })] }
  const after = { allow: [rule({ posts: ['会计'] }), rule({ posts: ['营业员', '支局长'] }), rule({ departments: [{ path: ['甲公司', '运营部'], descendants: true }] })], deny: [rule({ employmentUnified: ['外包制'] })] }
  const diff = diffRules(before, after)
  assert.equal(diff.changed, true)
  // A moved rule is unchanged; an edited one is paired with the rule it shares conditions with, not the next in order.
  assert.deepEqual(diff.allow.map(change => [change.status, change.before, change.after]),
    [['same', 3, 1], ['changed', 2, 2], ['added', null, 3], ['removed', 1, null]])
  const edited = diff.allow[1].fields
  assert.deepEqual(edited.find(field => field.key === 'posts'), { key: 'posts', label: '岗位', added: ['支局长'], removed: [], kept: ['营业员'] })
  assert.deepEqual(edited.find(field => field.key === 'employmentUnified')!.removed, ['合同制'])
  assert.deepEqual(diff.allow[2].fields.find(field => field.key === 'departments')!.added, ['甲公司 / 运营部（含下级）'])
  assert.deepEqual(diff.allow[3].fields.find(field => field.key === 'staffNos')!.removed, ['0001'])
  assert.deepEqual(diff.deny.map(change => change.status), ['same'])
  const shorter = diffRules(before, { allow: [before.allow[0]], deny: [] })
  assert.deepEqual(shorter.allow.map(change => [change.status, change.before, change.after]), [['same', 1, 1], ['removed', 2, null], ['removed', 3, null]])
  assert.deepEqual(shorter.deny.map(change => change.status), ['removed'])
  assert.deepEqual(diffRules({ allow: [], deny: [] }, { allow: [rule({ staffNos: ['1'] })], deny: [] }).allow.map(change => change.status), ['added'])
  assert.equal(diffRules(before, JSON.parse(JSON.stringify(before))).changed, false)
  // Only the departments' scope changed: that is a change too.
  const narrower = diffRules({ allow: [rule({ departments: [{ path: ['甲'], descendants: true }] })], deny: [] }, { allow: [rule({ departments: [{ path: ['甲'], descendants: false }] })], deny: [] })
  assert.deepEqual(narrower.allow.map(change => change.status), ['added', 'removed'], 'no condition in common')
  const wider = diffRules({ allow: [rule({ departments: [{ path: ['甲'], descendants: false }], posts: ['会计'] })], deny: [] },
    { allow: [rule({ departments: [{ path: ['甲'], descendants: true }], posts: ['会计'] })], deny: [] })
  assert.deepEqual(wider.allow.map(change => change.status), ['changed'])
  assert.deepEqual(wider.allow[0].fields.find(field => field.key === 'departments'), { key: 'departments', label: '部门', added: ['甲（含下级）'], removed: ['甲（仅本部门）'], kept: [] })
})

test('rules and missing directory entries read as lines', () => {
  assert.equal(describeRule(rule({ departments: [{ path: ['甲公司', null, '服务组'], descendants: false }], posts: ['营业员', '会计'] })), '部门 甲公司 / 服务组（仅本部门） · 岗位 营业员、会计')
  assert.equal(describeRule(rule({ staffNos: ['0001', '0002'], posts: ['0001'] }), staffNo => `测试（${staffNo}）`), '人员 测试（0001）、测试（0002） · 岗位 0001')
  assert.deepEqual(missingLines({ staffNos: ['9999'], departments: [['甲公司', '旧部门']], employmentUnified: [], employmentLocal: [], posts: ['旧岗位'] }),
    ['人员（工号）：9999', '部门：甲公司 / 旧部门', '岗位：旧岗位'])
})
