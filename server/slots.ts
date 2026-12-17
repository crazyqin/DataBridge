import { HttpError } from './errors.ts'

/**
 * Concurrent calls counted per tenant. A tenant whose upstream is slow fills only its own slots, so the other
 * tenants' calls are never turned away because of it.
 */
export class TenantSlots {
  private readonly active = new Map<number, number>()
  private readonly limitOf: (tenantId: number) => number

  /** limit is the same for every tenant, or looked up per tenant on each call so changes apply at once. */
  constructor(limit: number | ((tenantId: number) => number)) {
    this.limitOf = typeof limit === 'number' ? () => limit : limit
  }

  /** The tenant's calls running and its limit. */
  usage(tenantId: number): { active: number; limit: number } {
    return { active: this.active.get(tenantId) ?? 0, limit: this.limitOf(tenantId) }
  }

  /** Calls running per tenant. */
  all(): Map<number, number> {
    return new Map(this.active)
  }

  /** A release function, or undefined when the tenant has no free slot. Releasing twice has no effect. */
  take(tenantId: number): (() => void) | undefined {
    const count = this.active.get(tenantId) ?? 0
    if (count >= this.limitOf(tenantId)) return undefined
    this.active.set(tenantId, count + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.active.get(tenantId) ?? 1) - 1
      if (remaining) this.active.set(tenantId, remaining)
      else this.active.delete(tenantId)
    }
  }
}

/** The limits of SQL API calls, read on every attempt so that a change applies at once. */
export interface SqlLimits { database: number; tenant: number; user: number; queueSeconds: number; queueMax: number }
export interface SqlCaller { databaseKey: string; tenantId: number; user: string }

interface Waiter { caller: SqlCaller; grant: (release: () => void) => void; fail: (error: Error) => void }

/**
 * Concurrent SQL API calls, counted per database (across tenants), per tenant and per person. A call that finds no
 * free slot waits its turn for a while; a waiting call starts as soon as all three of its counts allow, earlier
 * callers first.
 */
export class SqlSlots {
  private readonly databases = new Map<string, number>()
  private readonly tenants = new Map<number, number>()
  private readonly users = new Map<string, number>()
  private readonly waiting: Waiter[] = []
  private readonly limits: (caller: SqlCaller) => SqlLimits

  constructor(limits: (caller: SqlCaller) => SqlLimits) {
    this.limits = limits
  }

  /**
   * Resolves with a release function once the call may run; rejects with 503 when the wait is over or the queue is full.
   * A call that fits starts at once even while others wait: each release first starts the waiting calls that fit, so
   * every call still waiting is held up by a full count and could not use the slot now. The queue limit applies only
   * to calls that have to wait, so a full queue for one database does not turn away calls to another.
   */
  acquire(caller: SqlCaller, signal?: AbortSignal): Promise<() => void> {
    // The caller may have gone away while its identity was being verified; an aborted signal fires no more events.
    if (signal?.aborted) return Promise.reject(gone())
    if (this.fits(caller)) return Promise.resolve(this.take(caller))
    const { queueSeconds, queueMax } = this.limits(caller)
    if (this.waiting.length >= queueMax) return Promise.reject(busy())
    return new Promise((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
        const index = this.waiting.indexOf(waiter)
        if (index >= 0) this.waiting.splice(index, 1)
      }
      const waiter: Waiter = { caller, grant: release => { leave(); resolve(release) }, fail: error => { leave(); reject(error) } }
      const aborted = () => waiter.fail(gone())
      const timer = setTimeout(() => waiter.fail(busy()), queueSeconds * 1000)
      signal?.addEventListener('abort', aborted)
      this.waiting.push(waiter)
    })
  }

  /** Starts the waiting calls that fit now; after a release and after limits were raised. */
  pump() {
    for (const waiter of [...this.waiting]) {
      if (this.fits(waiter.caller)) waiter.grant(this.take(waiter.caller))
    }
  }

  /** Calls running and waiting, per database. */
  usage(): Map<string, { running: number; waiting: number }> {
    const usage = new Map<string, { running: number; waiting: number }>()
    for (const [key, running] of this.databases) usage.set(key, { running, waiting: 0 })
    for (const { caller } of this.waiting) {
      const entry = usage.get(caller.databaseKey) ?? { running: 0, waiting: 0 }
      entry.waiting++
      usage.set(caller.databaseKey, entry)
    }
    return usage
  }

  private fits(caller: SqlCaller): boolean {
    const limits = this.limits(caller)
    return (this.databases.get(caller.databaseKey) ?? 0) < limits.database
      && (this.tenants.get(caller.tenantId) ?? 0) < limits.tenant
      && (this.users.get(userKey(caller)) ?? 0) < limits.user
  }

  private take(caller: SqlCaller): () => void {
    const user = userKey(caller)
    add(this.databases, caller.databaseKey, 1)
    add(this.tenants, caller.tenantId, 1)
    add(this.users, user, 1)
    let released = false
    return () => {
      if (released) return
      released = true
      add(this.databases, caller.databaseKey, -1)
      add(this.tenants, caller.tenantId, -1)
      add(this.users, user, -1)
      this.pump()
    }
  }
}

const userKey = (caller: SqlCaller) => `${caller.tenantId}/${caller.user}`
const busy = () => new HttpError(503, '查询繁忙，请稍后重试')
const gone = () => new HttpError(499, '调用方已断开')

function add<K>(counts: Map<K, number>, key: K, delta: number) {
  const next = (counts.get(key) ?? 0) + delta
  if (next > 0) counts.set(key, next)
  else counts.delete(key)
}
