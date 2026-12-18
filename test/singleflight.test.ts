import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Apis } from '../server/apis.ts'
import { createApp } from '../server/app.ts'
import { Auth } from '../server/auth.ts'
import { loadConfig } from '../server/config.ts'
import { openDb } from '../server/db.ts'
import { Logs } from '../server/logs.ts'
import { Flights } from '../server/singleflight.ts'
import { Sources } from '../server/sources.ts'
import { DEFAULT_TENANT } from '../server/tenants.ts'

const PG_URL = process.env.TEST_PG_URL

test('identical calls in flight share one run; callers give up on their own; nothing is kept afterwards', async () => {
  const flights = new Flights()
  let runs = 0
  const slow = (value: string) => async () => {
    runs++
    await new Promise(resolve => setTimeout(resolve, 150))
    return value
  }
  const joinedBy: string[] = []
  const leader = flights.run(1, 'k', 'r1', true, 1000, slow('a'))
  const follower = flights.run(1, 'k', 'r2', true, 1000, slow('b'), id => joinedBy.push(id))
  const impatient = flights.run(1, 'k', 'r3', true, 20, slow('c'))
  const other = flights.run(1, 'other', 'r4', true, 1000, slow('d'))
  await assert.rejects(impatient, /等待相同请求的结果超时/)
  assert.deepEqual(await Promise.all([leader, follower, other]), ['a', 'a', 'd'])
  assert.deepEqual([runs, joinedBy], [2, ['r1']])
  // Done calls are not cached; without joining, a duplicate runs on its own but is still counted.
  assert.equal(await flights.run(1, 'k', 'r5', true, 1000, slow('e')), 'e')
  const a = flights.run(2, 'k2', 'r6', false, 1000, slow('f')), b = flights.run(2, 'k2', 'r7', false, 1000, slow('g'))
  assert.deepEqual(await Promise.all([a, b]), ['f', 'g'])
  const stats = flights.snapshot()
  assert.deepEqual({ ...stats.get(1), since: undefined }, { calls: 5, duplicates: 2, joined: 2, peak: 3, since: undefined })
  assert.deepEqual({ ...stats.get(2), since: undefined }, { calls: 2, duplicates: 1, joined: 0, peak: 2, since: undefined })
  // A failure reaches every caller that joined, and is not kept either.
  const failing = flights.run(3, 'k3', 'r8', true, 1000, async () => { await new Promise(resolve => setTimeout(resolve, 50)); throw new Error('boom') })
  const joining = flights.run(3, 'k3', 'r9', true, 1000, slow('h'))
  await assert.rejects(failing, /boom/)
  await assert.rejects(joining, /boom/)
  assert.equal(await flights.run(3, 'k3', 'r10', true, 1000, slow('i')), 'i')
})

test('each caller of a shared call can leave on its own; the work is cancelled only when all have left', async () => {
  const flights = new Flights()
  const signals: AbortSignal[] = []
  let runs = 0
  const slow = (value: string, ms = 200) => (signal: AbortSignal) => {
    runs++
    signals.push(signal)
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => resolve(value), ms)
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) })
    })
  }
  const abortAt = (ms: number) => { const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal }
  const timed = async <T>(work: Promise<T>) => { const started = performance.now(); try { return { value: await work, ms: performance.now() - started } } catch (error) { return { error: error as { status: number }, ms: performance.now() - started } } }

  // The first caller leaves: the others still get the result, and the work is not cancelled.
  let [first, second] = await Promise.all([timed(flights.run(1, 'a', 'r1', true, 5000, slow('A'), undefined, abortAt(50))),
    timed(flights.run(1, 'a', 'r2', true, 5000, slow('B')))])
  assert.deepEqual([first.error?.status, second.value, runs], [499, 'A', 1])
  assert.ok(first.ms < 150, `left after ${first.ms} ms`)
  assert.equal(signals[0].aborted, false)

  // A follower leaves: it returns at once, the first caller gets the result.
  ;[first, second] = await Promise.all([timed(flights.run(1, 'b', 'r3', true, 5000, slow('C'))),
    timed(flights.run(1, 'b', 'r4', true, 5000, slow('D'), undefined, abortAt(50)))])
  assert.deepEqual([first.value, second.error?.status, runs], ['C', 499, 2])
  assert.ok(second.ms < 150)

  // Everybody leaves: the work is cancelled, and an identical call from then on runs anew.
  const all = await Promise.all([timed(flights.run(1, 'c', 'r5', true, 5000, slow('E'), undefined, abortAt(30))),
    timed(flights.run(1, 'c', 'r6', true, 5000, slow('F'), undefined, abortAt(60)))])
  assert.deepEqual(all.map(result => result.error?.status), [499, 499])
  assert.equal(signals[2].aborted, true)
  assert.equal(await flights.run(1, 'c', 'r7', true, 5000, slow('G', 10)), 'G')
  assert.equal(runs, 4)

  // Each waits its own time: the impatient one gets 504, the other the result.
  ;[first, second] = await Promise.all([timed(flights.run(1, 'd', 'r8', true, 5000, slow('H'))),
    timed(flights.run(1, 'd', 'r9', true, 40, slow('I')))])
  assert.deepEqual([first.value, second.error?.status], ['H', 504])
  // A caller already gone does not start or join anything.
  const gone = new AbortController()
  gone.abort()
  await assert.rejects(flights.run(1, 'e', 'r10', true, 5000, slow('J'), undefined, gone.signal), (error: { status: number }) => error.status === 499)
  assert.equal(runs, 5)
})

test('the key tells apart everything that can change a result, including who calls', () => {
  const base = { tenant: 1, api: 7, version: 3, source: [2, 5], sql: 'SELECT $1', values: ['x'], identity: { staff: 'A' } }
  const key = Flights.key(base)
  assert.equal(Flights.key({ ...base }), key)
  for (const change of [{ tenant: 2 }, { api: 8 }, { version: 4 }, { source: [2, 6] }, { sql: 'SELECT $1 ' }, { values: ['y'] },
    { identity: { staff: 'B' } }, { identity: { staff: 'A', dept: 'x' } }, { page: 2, pageSize: 10 }]) {
    assert.notEqual(Flights.key({ ...base, ...change } as never), key, JSON.stringify(change))
  }
})

test('a realtime API that coalesces serves identical concurrent calls from one query, each logged with its timing',
  { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'databridge-flights-'))
    // One query at a time per tenant: without joining, concurrent calls would be turned away.
    const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none'), MAX_CONCURRENT_QUERIES: '1' })
    const db = openDb(config.dbFile), sources = new Sources(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
    const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs })
    try {
      const url = new URL(PG_URL!)
      const source = sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
        username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
      const api = apis.save(DEFAULT_TENANT, undefined, { name: 'slow', code: 'slow', path: '/open/slow', mode: 'REALTIME', auth: 'PUBLIC', enabled: true,
        datasourceId: source.id, sql: 'SELECT :id AS id, pg_backend_pid() AS pid FROM pg_sleep(0.4)', params: [{ name: 'id', type: 'integer' }], coalesce: true })
      assert.equal(api.coalesce, true)
      const calls = await Promise.all([1, 1, 1, 1, 2].map(id => app.request(`/open/slow?id=${id}`)))
      const bodies = await Promise.all(calls.map(response => response.json()))
      // Four identical calls: one query; the fifth has other parameters and finds the only slot taken.
      assert.deepEqual(calls.map(response => response.status), [200, 200, 200, 200, 503])
      assert.equal(new Set(bodies.slice(0, 4).map(body => body.data[0].pid)).size, 1)
      const traces = logs.list({ tenantId: DEFAULT_TENANT, unrouted: false }, {}).items.map(item => logs.detail({ tenantId: DEFAULT_TENANT, unrouted: false }, item.id).request!)
      assert.equal(traces.length, 5)
      const ran = traces.filter(trace => trace.status === 200 && !trace.queryTiming!.joined)
      const joined = traces.filter(trace => trace.queryTiming?.joined)
      assert.deepEqual([ran.length, joined.length], [1, 3])
      assert.ok(ran[0].queryTiming!.executeMs >= 300, JSON.stringify(ran[0].queryTiming))
      assert.deepEqual(ran[0].queryTiming!.slots, { active: 0, limit: 1 })
      assert.equal(joined[0].queryTiming!.slots, null)
      assert.deepEqual({ ...apis.flights.snapshot().get(api.id), since: undefined }, { calls: 5, duplicates: 3, joined: 3, peak: 4, since: undefined })

      // Switched off, identical calls each need a slot again.
      const current = apis.get(DEFAULT_TENANT, api.id)
      apis.save(DEFAULT_TENANT, api.id, { ...current, coalesce: false, version: current.version, projectVersion: current.projectVersion } as never)
      const separate = await Promise.all([1, 1].map(() => app.request('/open/slow?id=1')))
      assert.deepEqual(separate.map(response => response.status).sort(), [200, 503])
      // Only realtime APIs coalesce.
      assert.equal(apis.save(DEFAULT_TENANT, undefined, { name: 'm', code: 'm', path: '/open/m', mode: 'MANUAL', auth: 'PUBLIC',
        fields: [{ name: 'a', type: 'string' }], coalesce: true }).coalesce, false)
    } finally {
      apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
    }
  })

test('a caller that goes away while a shared realtime query runs is logged as 499; the query is cancelled when nobody waits',
  { skip: !PG_URL && 'set TEST_PG_URL to run integration tests' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'databridge-flights-cancel-'))
    const config = loadConfig({ DATA_DIR: dir, WEB_DIR: join(dir, 'none') })
    const db = openDb(config.dbFile), sources = new Sources(db, config), apis = new Apis(db, sources, config), logs = new Logs(db)
    const app = createApp({ config, db, auth: new Auth(db, config), sources, apis, logs })
    const url = new URL(PG_URL!)
    const pg = (await import('pg')).default
    const probe = new pg.Client({ host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
    await probe.connect()
    try {
      const source = sources.save(DEFAULT_TENANT, undefined, { name: 'pg', host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
        username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) })
      apis.save(DEFAULT_TENANT, undefined, { name: 'slow', code: 'slow', path: '/open/slow', mode: 'REALTIME', auth: 'PUBLIC', enabled: true,
        datasourceId: source.id, sql: 'SELECT :id AS id, pg_backend_pid() AS pid FROM pg_sleep(1)', params: [{ name: 'id', type: 'integer' }], coalesce: true })
      const call = async (query: string, abortAfter?: number) => {
        const controller = new AbortController()
        if (abortAfter !== undefined) setTimeout(() => controller.abort(), abortAfter)
        const started = performance.now()
        const response = await app.request(`/open/slow?${query}`, { signal: controller.signal })
        return { status: response.status, ms: performance.now() - started, body: response.status === 200 ? await response.json() : null }
      }
      const logged = () => logs.list({ tenantId: DEFAULT_TENANT, unrouted: false }, {}).items
        .map(item => ({ status: item.status, ok: item.ok, error: item.error, joined: logs.detail({ tenantId: DEFAULT_TENANT, unrouted: false }, item.id).request?.queryTiming?.joined ?? null }))
      const running = async () => Number((await probe.query("SELECT count(*) AS n FROM pg_stat_activity WHERE query LIKE '%pg_sleep(1)%' AND state = 'active' AND pid <> pg_backend_pid()")).rows[0].n)

      // The second caller leaves after 50 ms: it returns at once and is logged as 499, the first still gets its rows.
      const [first, second] = await Promise.all([call('id=1'), new Promise<Awaited<ReturnType<typeof call>>>(resolve => setTimeout(() => resolve(call('id=1', 50)), 20))])
      assert.deepEqual([first.status, second.status], [200, 499])
      assert.ok(second.ms < 400, `the second waited ${second.ms} ms`)
      assert.equal(first.body.data[0].id, 1)
      let entries = logged()
      assert.deepEqual(entries.map(entry => [entry.status, entry.ok, entry.error]).sort(), [[200, true, null], [499, false, '调用方已断开']])
      assert.ok(entries.find(entry => entry.status === 499)!.joined)

      // The first caller leaves: the query goes on for the one still waiting.
      const [leaving, staying] = await Promise.all([call('id=2', 50), new Promise<Awaited<ReturnType<typeof call>>>(resolve => setTimeout(() => resolve(call('id=2')), 20))])
      assert.deepEqual([leaving.status, staying.status, staying.body.data[0].id], [499, 200, 2])

      // Everybody leaves: the query is cancelled in the database within moments, and its slot and connection are free.
      const both = Promise.all([call('id=3', 50), call('id=3', 80)])
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(await running(), 1)
      assert.deepEqual((await both).map(result => result.status), [499, 499])
      const cancelled = performance.now()
      while (await running() && performance.now() - cancelled < 2000) await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(await running(), 0)
      assert.ok(performance.now() - cancelled < 700, `still running ${performance.now() - cancelled} ms after both left`)
      entries = logged()
      assert.deepEqual(entries.slice(0, 2).map(entry => entry.status), [499, 499])
      assert.equal((await call('id=4')).status, 200)
    } finally {
      await probe.end()
      apis.stopSchedules(); await apis.close(); await sources.closeAll(); db.close(); rmSync(dir, { recursive: true, force: true })
    }
  })
