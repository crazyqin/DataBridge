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
