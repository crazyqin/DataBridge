import type { Db } from './db.ts'
import { notFound } from './errors.ts'
import { body, choice, integer } from './input.ts'
import type { Json } from './json.ts'

/**
 * Where each user stands in the product tours of each tenant: not started (the welcome opens by itself), in progress,
 * paused, skipped or completed. A tour names a draft API it is building, so another browser can pick it up; nothing
 * typed into the form, and no credential, is kept here.
 */

export const TOURS = ['hello'] as const
export type TourName = typeof TOURS[number]
export const TOUR_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'PAUSED', 'SKIPPED', 'COMPLETED'] as const
export type TourStatus = typeof TOUR_STATUSES[number]
export interface TourState { tour: TourName; status: TourStatus; step: number; apiId: number | null; updatedAt: string | null }

interface Row { status: TourStatus; step: number; api_id: number | null; updated_at: string }

export class Tours {
  private readonly db: Db
  constructor(db: Db) { this.db = db }

  private name(tour: string | undefined): TourName {
    if (!TOURS.includes(tour as TourName)) throw notFound('没有这个新手指引')
    return tour as TourName
  }

  get(tenantId: number, username: string, tour: string | undefined): TourState {
    const name = this.name(tour)
    const row = this.db.prepare('SELECT status, step, api_id, updated_at FROM user_tour WHERE tenant_id = ? AND username = ? AND tour = ?')
      .get(tenantId, username, name) as Row | undefined
    return row ? { tour: name, status: row.status, step: row.step, apiId: row.api_id, updatedAt: row.updated_at }
      : { tour: name, status: 'NOT_STARTED', step: 0, apiId: null, updatedAt: null }
  }

  save(tenantId: number, username: string, tour: string | undefined, value: Json): TourState {
    const name = this.name(tour)
    const input = body(value)
    const status = choice(input, 'status', '指引状态', TOUR_STATUSES)
    const step = integer(input, 'step', '指引步骤', 0, 50, 0)
    const apiId = input.apiId === undefined || input.apiId === null ? null : integer(input, 'apiId', '指引中的接口', 1, Number.MAX_SAFE_INTEGER)
    this.db.prepare(`INSERT INTO user_tour (tenant_id, username, tour, status, step, api_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ'))
      ON CONFLICT (tenant_id, username, tour) DO UPDATE SET status = excluded.status, step = excluded.step,
        api_id = excluded.api_id, updated_at = excluded.updated_at`).run(tenantId, username, name, status, step, apiId)
    return this.get(tenantId, username, name)
  }
}
