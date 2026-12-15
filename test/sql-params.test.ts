import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSql } from '../server/sql.ts'
import { sqlParams } from '../web/src/sql-params.ts'

// The API editor adds request parameters from the SQL as it is written; it must find exactly what the server will.
test('the editor finds the same SQL parameters as the server', () => {
  for (const sql of [
    'SELECT * FROM t WHERE id = :id AND name = :name OR id = :id',
    "SELECT ':no', \"x:y\", $$ :no $$, $tag$ :no $tag$, E'it\\'s :no', 'it''s :no', x::text, :yes -- :no\n FROM t WHERE a = :a2",
    'SELECT 1 /* :no /* :nested */ :no */ FROM t WHERE (:status IS NULL OR status = :status)',
    'SELECT a[1:n], b FROM t WHERE d >= :_auth_staff_code ORDER BY :sort',
    'WITH x AS (SELECT :p1 AS v) SELECT * FROM x WHERE v <> :p2',
    'SELECT 1',
  ]) assert.deepEqual(sqlParams(sql), parseSql(sql).names, sql)
})
