import type { Api } from './apis.ts'
import type { Db } from './db.ts'
import { bad } from './errors.ts'
import { integer } from './input.ts'
import type { JsonObject } from './json.ts'
import { runSql, SqlError, type SqlResult } from './query.ts'
import type { SqlTrace } from './request-diagnostics.ts'
import { SqlSlots } from './slots.ts'
import { SqlSettings } from './sql-settings.ts'
import type { Sources } from './sources.ts'
import { checkQuery, loggedSql } from './sql.ts'

/** Rows returned when the caller does not say; small enough for an agent's context. */
const DEFAULT_ROWS = 200

export const emptySqlTrace = (): SqlTrace => ({ text: null, maxRows: null, staffNo: null, datasourceId: null, queuedMs: null,
  executionMs: null, columns: null, truncated: null, sqlstate: null, truncatedBy: null, bytes: null, message: null, position: null })

/** Runs the statements callers send to SQL APIs, within the platform's concurrency limits. */
export class SqlRunner {
  readonly settings: SqlSettings
  readonly slots: SqlSlots
  private readonly sources: Sources

  constructor(db: Db, sources: Sources) {
    this.sources = sources
    this.settings = new SqlSettings(db)
    this.slots = new SqlSlots(caller => this.settings.limits(caller))
  }

  /**
   * Checks the request {sql, maxRows}, waits for a slot and runs the statement as the API's database account.
   * trace is filled in as far as the call gets, for the call log.
   */
  async run(api: Pick<Api, 'tenantId' | 'datasourceId' | 'timeoutSeconds' | 'maxRows' | 'searchPath'>, input: JsonObject,
            caller: { tenantCode: string; staffNo: string }, trace: SqlTrace, signal?: AbortSignal): Promise<SqlResult & { queuedMs: number }> {
    const unknown = Object.keys(input).find(key => key !== 'sql' && key !== 'maxRows')
    if (unknown) throw bad(`未定义的参数 ${unknown}`)
    if (typeof input.sql !== 'string') throw bad('请在 sql 中填写要执行的 SQL')
    trace.text = loggedSql(input.sql)
    trace.staffNo = caller.staffNo
    trace.datasourceId = api.datasourceId
    checkQuery(input.sql)
    const maxRows = integer(input, 'maxRows', 'maxRows', 1, api.maxRows, Math.min(DEFAULT_ROWS, api.maxRows))
    trace.maxRows = maxRows
    // The database administrator sees in pg_stat_activity who runs each statement.
    const name = `databridge-sql/${caller.tenantCode}/${caller.staffNo}`.replace(/[^\x20-\x7e]/g, '?')
    const { config, databaseKey } = this.sources.client(api.datasourceId!, name)
    const waited = performance.now()
    // The wait is recorded also when it ends without a slot, to show where calls queue up.
    const release = await this.slots.acquire({ databaseKey, tenantId: api.tenantId, user: caller.staffNo }, signal)
      .finally(() => { trace.queuedMs = Math.round(performance.now() - waited) })
    const queuedMs = trace.queuedMs!
    const started = performance.now()
    try {
      const result = await runSql(config, input.sql, { timeoutSeconds: api.timeoutSeconds, maxRows, ...this.settings.sizes(), searchPath: api.searchPath, signal })
      trace.columns = result.columns.map(column => column.name)
      trace.truncated = result.truncated
      trace.truncatedBy = result.truncatedBy
      trace.bytes = result.bytes
      return { ...result, queuedMs }
    } catch (error) {
      if (error instanceof SqlError) {
        trace.sqlstate = error.error.sqlstate
        trace.message = error.error.message
        trace.position = error.error.position
      }
      throw error
    } finally {
      trace.executionMs = Math.round(performance.now() - started)
      release()
    }
  }
}
