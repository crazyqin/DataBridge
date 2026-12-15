import assert from 'node:assert/strict'
import { test } from 'node:test'
import { syncTestParams } from '../web/src/test-params.ts'
import { ExactNumber, ExactObject, parseExact, plainText, stringifyExact } from '../web/src/exact-json.ts'

const params = (...names: string[]) => names.map(name => ({ name, type: 'string' }))

test('test parameter templates cover declared types and ignore incomplete or duplicate names', () => {
  const result = syncTestParams([
    { name: 'q', type: 'string' }, { name: 'id', type: 'integer' }, { name: 'amount', type: 'decimal' },
    { name: 'enabled', type: 'boolean' }, { name: 'date', type: 'date' }, { name: 'at', type: 'datetime' },
    { name: '', type: 'string' }, { name: 'bad name', type: 'string' }, { name: 'q', type: 'integer' },
  ])!
  assert.deepEqual(JSON.parse(result), { q: '', id: 0, amount: 0, enabled: false, date: 'YYYY-MM-DD', at: 'YYYY-MM-DDTHH:mm:ss' })
  assert.equal(syncTestParams([]), '{}')
  assert.equal(syncTestParams([], ' \n'), '{}')
})

test('test parameters follow added, removed and renamed parameters and keep the values entered', () => {
  // The reported case: SQL with :stat_date and :area_name, values entered, then :area_name becomes :district.
  let current = syncTestParams(params('stat_date', 'area_name'))!
  current = current.replace('"stat_date": ""', '"stat_date": "2026-12-01"').replace('"area_name": ""', '"area_name": "城区"')
  const renamed = syncTestParams(params('stat_date', 'district'), current)!
  assert.deepEqual(JSON.parse(renamed), { stat_date: '2026-12-01', district: '' })
  // Added and removed; the order follows the declared parameters.
  assert.deepEqual(JSON.parse(syncTestParams(params('district', 'month', 'stat_date'), renamed)!), { district: '', month: '', stat_date: '2026-12-01' })
  assert.deepEqual(JSON.parse(syncTestParams([], renamed)!), {})
  // Nothing to change: the text stays exactly as typed.
  const typed = '{ "stat_date" : "2026-12-01",\n "district":"城区" }'
  assert.equal(syncTestParams(params('stat_date', 'district'), typed), typed)
})

test('syncing keeps exact numbers, nested values, falsy values and prototype-like names', () => {
  const current = ' {"id":9007199254740993,"amount":1.1000,"scale":1e40,"zero":-0,"enabled":false,"q":"","optional":null,"extra":{"items":["} , \\\"",0]}} \n'
  const names = ['id', 'amount', 'scale', 'zero', 'enabled', 'q', 'optional', 'extra']
  const synced = syncTestParams([...params(...names), { name: 'next', type: 'integer' }], current)!
  for (const literal of ['9007199254740993', '1.1000', '1e40', '-0', '"} , \\""']) assert.ok(synced.includes(literal), literal)
  assert.deepEqual(JSON.parse(synced), { ...JSON.parse(current), next: 0 })
  assert.equal(syncTestParams(params(...names), current), current)
  const proto = syncTestParams(params('__proto__', 'constructor'), '{"__proto__": "kept"}')!
  const parsed = JSON.parse(proto)
  assert.ok(Object.hasOwn(parsed, '__proto__'))
  assert.deepEqual([parsed.__proto__, parsed.constructor], ['kept', ''])
})

test('unfinished JSON and non-object input are left for the user to correct', () => {
  for (const current of ['{"q":', '{"q":"unfinished', '{"q": 01}', '{"q": 1,}', '[]', 'null', '1', 'true', '"text"']) {
    assert.equal(syncTestParams(params('q', 'other'), current), null, current)
  }
})

test('exact JSON reads and writes numbers as written and lays out like JSON.stringify', () => {
  const text = '{"big":9007199254740993,"dec":1.50,"exp":-1.5E-7,"list":[0,"",null,true,{"k":[]}],"esc":"a\\u0000\\n\\"b","empty":{}}'
  const value = parseExact(text) as ExactObject
  assert.equal(stringifyExact(value), text)
  assert.ok((value.entries[0][1] as ExactNumber).raw === '9007199254740993')
  const reference = JSON.parse(text.replace('9007199254740993', '1').replace('1.50', '2').replace('-1.5E-7', '3'))
  assert.equal(stringifyExact(parseExact(JSON.stringify(reference)), 2), JSON.stringify(reference, null, 2))
  assert.equal(plainText('文本'), '文本')
  assert.equal(plainText(new ExactNumber('1.50')), '1.50')
  assert.equal(plainText(null), 'null')
  for (const bad of ['', '{', '{"a" 1}', '[1 2]', 'tru', '01', '1.', '"\u0001"', '{} x']) assert.throws(() => parseExact(bad), SyntaxError, bad)
})
