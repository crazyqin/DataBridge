// Inside the server under test: reports event loop stalls, slow SQLite statements and long garbage collections.
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { PerformanceObserver } from 'node:perf_hooks'
import { isMainThread } from 'node:worker_threads'
if (isMainThread) {
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    if (now - last > 400) console.error(`STALL ${(now - last - 200).toFixed(0)} ms at ${new Date().toISOString()}`)
    last = now
  }, 200).unref()
  new PerformanceObserver(list => { for (const entry of list.getEntries()) if (entry.duration > 100) console.error(`GC ${entry.duration.toFixed(0)} ms kind ${entry.detail?.kind} at ${new Date().toISOString()}`) })
    .observe({ entryTypes: ['gc'] })
  const sql = new WeakMap()
  const prepare = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (text) { const statement = prepare.call(this, text); sql.set(statement, text); return statement }
  for (const method of ['run', 'get', 'all']) {
    const original = StatementSync.prototype[method]
    StatementSync.prototype[method] = function (...args) {
      const t = performance.now()
      try { return original.apply(this, args) } finally {
        const ms = performance.now() - t
        if (ms > 150) console.error(`SLOW SQL ${method} ${ms.toFixed(0)} ms at ${new Date().toISOString()}: ${String(sql.get(this)).replace(/\s+/g, ' ').slice(0, 160)}`)
      }
    }
  }
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (text) {
    const t = performance.now()
    try { return exec.call(this, text) } finally {
      const ms = performance.now() - t
      if (ms > 150) console.error(`SLOW EXEC ${ms.toFixed(0)} ms at ${new Date().toISOString()}: ${text.slice(0, 120)}`)
    }
  }
}
