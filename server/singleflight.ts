import { createHash } from 'node:crypto'
import { HttpError } from './errors.ts'
import { stringify, type Json } from './json.ts'

/**
 * Identical realtime queries in flight, by API. An identical call is one whose key (see key) equals another's
 * still running. Every call is counted, so duplicates show up in the monitor whether or not the API joins them;
 * an API that does (coalesce) lets a duplicate wait for the running call's result instead of querying again.
 * Nothing is kept once a call ends: results are never cached.
 */
export interface FlightStats {
  calls: number
  /** Calls that started while an identical one was running. */
  duplicates: number
  /** Duplicates that took the running call's result instead of querying. */
  joined: number
  /** The most identical calls running at once. */
  peak: number
  since: string
}

interface Flight<T> { promise: Promise<T>; leader: string; callers: number }

export class Flights {
  /** Keys in flight above which calls run on their own; joined callers per key above which further ones do. */
  static readonly MAX_KEYS = 1000
  static readonly MAX_JOINED = 200
  private readonly flights = new Map<string, Flight<unknown>>()
  private readonly stats = new Map<number, FlightStats>()

  /**
   * The key of a query call. Everything that can change its result is part of it: tenant, API and its configuration
   * version, data source and its version, the statement and its values (request parameters and the identity values
   * bound into it), paging, and the caller's whole verified identity, so that people never share a result.
   */
  static key(parts: Record<string, Json | undefined>): string {
    return createHash('sha256').update(stringify(Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== undefined)) as Json)).digest('hex')
  }

  private statsOf(apiId: number): FlightStats {
    let stats = this.stats.get(apiId)
    if (!stats) this.stats.set(apiId, stats = { calls: 0, duplicates: 0, joined: 0, peak: 0, since: new Date().toISOString() })
    return stats
  }

  /** Counters per API since the service started. */
  snapshot(): Map<number, FlightStats> {
    return new Map([...this.stats].map(([id, stats]) => [id, { ...stats }]))
  }

  /**
   * Runs work, or with join waits for the identical call already running (at most waitMs; a caller that gives up
   * leaves the others waiting). joined is told the running call's request ID.
   */
  async run<T>(apiId: number, key: string, requestId: string, join: boolean, waitMs: number, work: () => Promise<T>,
               joined?: (leader: string) => void): Promise<T> {
    const stats = this.statsOf(apiId)
    stats.calls++
    const running = this.flights.get(key) as Flight<T> | undefined
    if (running) {
      stats.duplicates++
      stats.peak = Math.max(stats.peak, running.callers + 1)
      if (join && running.callers <= Flights.MAX_JOINED) {
        stats.joined++
        running.callers++
        joined?.(running.leader)
        let timer: NodeJS.Timeout | undefined
        try {
          return await Promise.race([running.promise, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new HttpError(504, '等待相同请求的结果超时')), waitMs)
          })])
        } finally {
          clearTimeout(timer)
          running.callers--
        }
      }
      // Not joined: the call runs on its own and is counted while it runs.
      running.callers++
      try { return await work() } finally { running.callers-- }
    }
    if (this.flights.size >= Flights.MAX_KEYS) return work()
    const flight: Flight<T> = { promise: work(), leader: requestId, callers: 1 }
    stats.peak = Math.max(stats.peak, 1)
    this.flights.set(key, flight as Flight<unknown>)
    try {
      return await flight.promise
    } finally {
      this.flights.delete(key)
    }
  }
}
