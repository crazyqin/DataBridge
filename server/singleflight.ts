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

interface Flight<T> {
  promise: Promise<T>
  leader: string
  /**
   * Callers waiting for its result; when the last one leaves before it ends, the query is cancelled. Identical calls
   * running on their own are not among them (see Flights.running).
   */
  callers: number
  controller: AbortController
}

const gone = () => new HttpError(499, '调用方已断开')

/**
 * Waits for a flight on behalf of one caller: until it ends, the caller's own signal aborts (499) or its own time is
 * up (504). Whichever way the caller leaves, it stops counting; the last to leave a flight still running cancels it.
 */
async function wait<T>(flight: Flight<T>, signal: AbortSignal | undefined, waitMs: number, leave: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    if (signal?.aborted) throw gone()
    return await Promise.race([flight.promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(504, '等待相同请求的结果超时')), waitMs)
      onAbort = () => reject(gone())
      signal?.addEventListener('abort', onAbort, { once: true })
    })])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    leave()
  }
}

export class Flights {
  /** Keys in flight above which calls run on their own; joined callers per key above which further ones do. */
  static readonly MAX_KEYS = 1000
  static readonly MAX_JOINED = 200
  private readonly flights = new Map<string, Flight<unknown>>()
  /** Identical calls running by key, whether they wait for a shared one or run on their own; for the counters only. */
  private readonly running = new Map<string, number>()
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
   * Runs work, or with join waits for the identical call already running. Each caller waits on its own: its signal
   * (the request's) makes it leave at once with 499, and it waits at most waitMs (504); others keep waiting. work gets a
   * signal of its own, aborted only when every caller has left before it ended, to cancel the query in the database.
   * A call that does not join (join off, the running call full, too many keys) runs work with the caller's signal.
   * joined is told the running call's request ID.
   */
  async run<T>(apiId: number, key: string, requestId: string, join: boolean, waitMs: number, work: (signal: AbortSignal) => Promise<T>,
               joined?: (leader: string) => void, signal?: AbortSignal): Promise<T> {
    const stats = this.statsOf(apiId)
    stats.calls++
    if (signal?.aborted) throw gone()
    const same = this.running.get(key) ?? 0
    if (same) stats.duplicates++
    stats.peak = Math.max(stats.peak, same + 1)
    this.running.set(key, same + 1)
    try {
      return await this.start(key, requestId, join, waitMs, work, stats, joined, signal)
    } finally {
      const left = (this.running.get(key) ?? 1) - 1
      if (left) this.running.set(key, left)
      else this.running.delete(key)
    }
  }

  private start<T>(key: string, requestId: string, join: boolean, waitMs: number, work: (signal: AbortSignal) => Promise<T>,
                   stats: FlightStats, joined?: (leader: string) => void, signal?: AbortSignal): Promise<T> {
    const running = this.flights.get(key) as Flight<T> | undefined
    if (join && running && running.callers <= Flights.MAX_JOINED) {
      stats.joined++
      joined?.(running.leader)
      return this.follow(key, running, signal, waitMs)
    }
    // On its own: nobody else waits for it, so the caller leaving cancels it.
    if (!join || running || this.flights.size >= Flights.MAX_KEYS) return work(signal ?? new AbortController().signal)
    const controller = new AbortController()
    const flight: Flight<T> = { promise: work(controller.signal), leader: requestId, callers: 0, controller }
    // Nobody may be waiting when it fails (all left); the failure is theirs to see, not an unhandled rejection.
    flight.promise.catch(() => {})
    this.flights.set(key, flight as Flight<unknown>)
    void flight.promise.finally(() => { if (this.flights.get(key) === flight) this.flights.delete(key) }).catch(() => {})
    return this.follow(key, flight, signal, waitMs)
  }

  private follow<T>(key: string, flight: Flight<T>, signal: AbortSignal | undefined, waitMs: number): Promise<T> {
    flight.callers++
    let settled = false
    void flight.promise.then(() => { settled = true }, () => { settled = true })
    return wait(flight, signal, waitMs, () => {
      flight.callers--
      if (flight.callers > 0 || settled) return
      // The last caller left before the result: cancel the query, and let identical calls from now on start their own.
      if (this.flights.get(key) === flight) this.flights.delete(key)
      flight.controller.abort()
    })
  }
}
