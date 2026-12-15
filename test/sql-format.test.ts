import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSql } from '../server/sql.ts'
import { formatSql } from '../web/src/sql-format.ts'
import { sqlLiterals } from '../web/src/sql-params.ts'

const tricky = `select d.id::text as id, d.amount::numeric(12,2), 'it''s :no' as s, E'a\\'b :no' as e, $$ body :no ; $$ as dq,
$fn$ x
  keep   this $fn$ as body -- note :no
from dept d /* block :no /* nested */ */ where d.region = :area_name and d.day >= :stat_date
and (:status is null or d.status = :status) and d.owner = :_auth_staff_code and d.json->>'k' = 'v' and a[1:2] = 1 order by d.id`

test('formatting changes layout only: casts, parameters, strings, dollar quotes and comments stay as written', async () => {
  const result = await formatSql(tricky)
  assert.ok('text' in result, JSON.stringify(result))
  const text = (result as { text: string }).text
  assert.notEqual(text, tricky)
  assert.deepEqual(sqlLiterals(text), sqlLiterals(tricky))
  assert.deepEqual(parseSql(text).names, parseSql(tricky).names)
  for (const kept of ['::numeric(12, 2)', "'it''s :no'", "E'a\\'b :no'", '$$ body :no ; $$', '$fn$ x\n  keep   this $fn$', '-- note :no', '/* block :no /* nested */ */', ':_auth_staff_code']) {
    assert.ok(text.includes(kept) || text.includes(kept.replace('(12, 2)', '(12,2)')), kept)
  }
  // Formatting what is already formatted changes nothing.
  assert.deepEqual(await formatSql(text), { text })
})

test('a statement the formatter cannot read, or would change, is left as written', async () => {
  const broken = await formatSql("select 'unterminated")
  assert.ok('error' in broken)
  // The guard compares what must not change; any difference is refused.
  assert.notDeepEqual(sqlLiterals("select ':a'"), sqlLiterals("select ': a'"))
  assert.notDeepEqual(sqlLiterals('select x::int'), sqlLiterals('select x: :int'))
  assert.notDeepEqual(sqlLiterals('select 1 -- c\nfrom t'), sqlLiterals('select 1 -- c from t'))
})
