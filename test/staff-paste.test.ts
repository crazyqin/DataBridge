import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchPasted, parsePasted } from '../web/src/staff-paste.ts'

const directory = [{ staffNo: '1', name: '张三' }, { staffNo: '2', name: '李四' }, { staffNo: '3', name: '王五' },
  { staffNo: '00103741', name: '赵六(外包)' }, { staffNo: 'A-7', name: 'Li Ming' }]
/** As the editor does: the words are looked up exactly, and only the people found are known. */
const paste = (text: string) => {
  const entries = parsePasted(text)
  if (!entries) return null
  const words = entries.flatMap(entry => entry.words)
  return matchPasted(entries, directory.filter(person => words.includes(person.staffNo)))
}
const added = (staffNos: string[]) => ({ staffNos, unknown: [], renamed: [] })

test('a pasted list is read as numbers or as names with numbers, however it is separated', () => {
  for (const text of ['1,2,3', '1，2，3', '1、2、3', '1;2；3', '1 2 3', '1\n2\r\n3\n', '１，２，３', "'1','2','3'", '1,2,3,', '1,2,2,3,1',
    '张三(1),李四(2),王五(3)', '张三（1）、李四（2）、王五（3）', '张三 (1) 李四 (2) 王五 (3)', '张三(1)李四(2)王五(3)', '张三( 1 )\n李四( 2 )\n王五( 3 )',
    '1(张三),2(李四),3(王五)', '张三【1】 李四[2] 王五<3>', '张三\t1\n李四\t2\n王五\t3', '1\t张三\n2\t李四\n3\t王五', '张三,1\n李四,2\n王五,3', '1,张三(1),李四(2),3']) {
    assert.deepEqual(paste(text), added(['1', '2', '3']), JSON.stringify(text))
  }
  assert.deepEqual(paste('张三(1)'), added(['1']), 'one person with a number')
  assert.deepEqual(paste('赵六(外包)(00103741)，Li Ming (A-7)'), added(['00103741', 'A-7']), 'brackets and spaces in names')
})

test('a single name or number is left to the search', () => {
  for (const text of ['', ' \n', ',', '1', ' 00103741 ', '张三', 'Li Ming', '张三\n']) assert.equal(paste(text), null, JSON.stringify(text))
})

test('what the directory does not settle is reported, not added or dropped in silence', () => {
  assert.deepEqual(paste('1,99,2'), { staffNos: ['1', '2'], unknown: ['99'], renamed: [] })
  assert.deepEqual(paste('1 99 2'), { staffNos: ['1', '2'], unknown: ['99'], renamed: [] })
  assert.deepEqual(paste('张三(1)，钱七（99）'), { staffNos: ['1'], unknown: ['钱七(99)'], renamed: [] })
  assert.deepEqual(paste('张三,李四'), { staffNos: [], unknown: ['张三', '李四'], renamed: [] }, 'names alone are not guessed')
  assert.deepEqual(paste('103741,1'), { staffNos: ['1'], unknown: ['103741'], renamed: [] }, 'leading zeros count')
  assert.deepEqual(paste('李四(1),王五(3)'), { staffNos: ['1', '3'], unknown: [], renamed: [{ text: '李四(1)', name: '张三' }] })
})
