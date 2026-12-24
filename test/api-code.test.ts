import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codeFromPath } from '../server/api-code.ts'
import { Apis } from '../server/apis.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'
import { codeAfterPathChange, codeFromPath as previewed } from '../web/src/api-code.ts'

test('a path gives an identifier, and the form previews the same one', () => {
  for (const [path, code] of [
    ['/open/contacts', 'contacts'], ['/open/crm/customer-list', 'crm_customer_list'], ['/open/2024/report', 'api_2024_report'],
    ['/open/sales/hello', 'sales_hello'], ['/open/a/-b-', 'a_b'], ['/open/--', 'api_'], ['/open/' + 'x'.repeat(200), 'x'.repeat(100)],
    ['/open/' + '1'.repeat(200), 'api_' + '1'.repeat(96)],
  ]) {
    assert.equal(codeFromPath(path), code, path)
    assert.equal(previewed(path), code, `preview of ${path}`)
    assert.match(code, /^[A-Za-z][A-Za-z0-9_]{0,99}$/)
  }
})

test('the form keeps a code the user chose and lets go of one that came from the path', () => {
  const saved = { path: '/open/contacts', code: 'contacts' }
  assert.equal(codeAfterPathChange('', '/open/', '/open/c', null), '', 'a new API: made on saving')
  assert.equal(codeAfterPathChange('mine', '/open/', '/open/c', null), 'mine')
  assert.equal(codeAfterPathChange('contacts', '/open/contacts', '/open/staff', saved), '')
  assert.equal(codeAfterPathChange('contacts_2', '/open/contacts', '/open/staff', { ...saved, code: 'contacts_2' }), '', 'numbered as a duplicate')
  assert.equal(codeAfterPathChange('contacts_copy', '/open/contacts_copy', '/open/staff', { path: '/open/contacts_copy', code: 'contacts_copy' }), '', 'a copy')
  assert.equal(codeAfterPathChange('contacts_2024', '/open/contacts', '/open/staff', saved), 'contacts_2024')
  assert.equal(codeAfterPathChange('crm', '/open/contacts', '/open/staff', { ...saved, code: 'crm' }), 'crm')
  assert.equal(codeAfterPathChange('', '/open/staff', '/open/contacts', saved), 'contacts', 'back to the saved path')
  assert.equal(codeAfterPathChange('crm', '/open/', '/open/crm/customer', null), 'crm', 'entered before the path')
  assert.equal(codeAfterPathChange('crm', '/open/crm', '/open/crm', null), 'crm', 'the path was only visited')
})

test('an API saved without a code gets a free one from its path, across tenants and at the maximum length', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-code-'))
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'synthetic-code-password', WEB_DIR: join(dir, 'none') })
  const db = openDb(config.dbFile), sources = new Sources(db, config), apis = new Apis(db, sources, config)
  const manual = (path: string, more = {}) => ({ name: path.slice(-90), path, mode: 'MANUAL', auth: 'PUBLIC', enabled: false,
    fields: [{ name: 'id', type: 'string', required: true }], filters: ['id'], maxRows: 200, ...more })
  try {
    const first = apis.save(DEFAULT_TENANT, undefined, manual('/open/a-b', { code: '' }))
    assert.equal(first.code, 'a_b')
    const second = apis.save(DEFAULT_TENANT, undefined, manual('/open/a/b'))
    assert.equal(second.code, 'a_b_2')
    assert.equal(apis.save(DEFAULT_TENANT, undefined, manual('/open/a/b', { name: 'post', method: 'POST' })).code, 'a_b_3', 'same path, another method')
    assert.throws(() => apis.save(DEFAULT_TENANT, undefined, manual('/open/other', { code: 'a_b' })), /接口编码已存在/, 'a code the user chose is not renumbered')
    assert.throws(() => apis.save(DEFAULT_TENANT, undefined, manual('/open/other', { code: '1bad' })), /接口编码格式不正确/)

    const sales = apis.tenants.create({ code: 'sales', name: '销售部' })
    apis.save(DEFAULT_TENANT, undefined, manual('/open/taken', { code: 'sales_list' }))
    assert.equal(apis.save(sales.id, undefined, manual('/open/sales/list')).code, 'sales_list_2', 'taken in another tenant')

    const long = '/open/' + 'x'.repeat(150)
    assert.equal(apis.save(DEFAULT_TENANT, undefined, manual(long)).code, 'x'.repeat(100))
    assert.equal(apis.save(DEFAULT_TENANT, undefined, manual(long + 'y')).code, 'x'.repeat(98) + '_2')

    // Saving again without a code: its own code is not a duplicate, and a new path gives a new one.
    const again = apis.save(DEFAULT_TENANT, first.id, manual('/open/a-b', { code: '', version: first.version }))
    assert.equal(again.code, 'a_b')
    assert.equal(apis.save(DEFAULT_TENANT, first.id, manual('/open/c', { code: '', version: again.version })).code, 'c')
  } finally {
    apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
