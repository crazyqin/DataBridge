import pg from 'pg'
import Cursor from 'pg-cursor'
import { parse as parseArray } from 'postgres-array'
import { HttpError } from './errors.ts'
import { numberFromText, parse as parseJson, stringify, type Json } from './json.ts'
import { pause } from './row-store.ts'

// Result values are converted to JSON without losing precision or time zones:
// int8/numeric keep exact digits, timestamps become ISO 8601, times keep fractions and offsets.

type Parser = (text: string) => Json

const exactNumber: Parser = text => /^-?(NaN|Infinity)$/.test(text) ? text : numberFromText(text)
const float: Parser = text => { const n = Number(text); return Number.isFinite(n) ? n : text }
const timestamp: Parser = text => text.replace(' ', 'T')
// The session time zone is fixed per pool; PostgreSQL prints offsets as "+08" or "+05:30".
const withOffset = (text: string) => text.replace(/([+-]\d{2})$/, '$1:00').replace(/\+00:00$/, 'Z')
const timestamptz: Parser = text => withOffset(text.replace(' ', 'T'))
const bytea: Parser = text => Buffer.from(text.slice(2), 'hex').toString('base64')

const scalar: Record<number, Parser> = {
  20: exactNumber, 1700: exactNumber, 700: float, 701: float,
  1082: t => t, 1083: t => t, 1266: withOffset, 1114: timestamp, 1184: timestamptz, 1186: t => t,
  114: parseJson, 3802: parseJson, 17: bytea,
}
const arrays: Record<number, number> = {
  1016: 20, 1231: 1700, 1021: 700, 1022: 701, 1182: 1082, 1183: 1083, 1270: 1266,
  1115: 1114, 1185: 1184, 1187: 1186, 199: 114, 3807: 3802, 1001: 17,
}

export const typeParsers = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (scalar[oid]) return scalar[oid]
    if (arrays[oid]) return (text: string) => parseArray(text, scalar[arrays[oid]])
    return pg.types.getTypeParser(oid, format)
  },
}

/** The message when the database could not be reached or signed in to; its detail names the server or the account. */
export const CONNECTION_FAILED = '数据源连接失败'

export class SourceError extends HttpError {
  readonly detail: string
  constructor(status: number, message: string, detail: string) {
    super(status, message)
    this.detail = detail
  }
}

function sourceError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  const e = error as { code?: string; message?: string }
  const detail = e.code ? `${e.code}: ${e.message}` : String(e.message ?? error)
  if (e.code === '57014') return new SourceError(504, '数据源查询超时', detail)
  if (e.code === '25006') return new SourceError(400, 'SQL 只能读取数据', detail)
  const sqlState = e.code && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined
  if (!sqlState || /^(08|28|3D|53|57P)/.test(sqlState)) return new SourceError(502, CONNECTION_FAILED, detail)
  return new SourceError(502, '数据源查询失败', detail)
}

export interface QueryResult { rows: Record<string, Json>[]; truncated: boolean; columns: string[] }

export interface Statement { text: string; values: (string | null)[]; maxRows: number }
interface RawResult { rows: Json[][]; truncated: boolean; columns: string[] }
const READ_BATCH = 5000
/** pg-pool's error when no pooled connection became free within connectionTimeoutMillis. */
const POOL_WAIT_TIMEOUT = 'timeout exceeded when trying to connect'

/**
 * Where a query's time went (filled in by runStatements), to tell a slow database from a full pool or slow conversion.
 * Times are in milliseconds.
 */
export interface QueryTiming {
  /** Getting a connection from the pool: waiting for a free one, or opening a new one (newConnection). */
  acquireMs: number
  /** Whether a connection was got; a query that failed without one failed to connect. */
  connected: boolean
  newConnection: boolean
  /** The pool when the query asked for a connection; waiting counts the requests queued before it. */
  pool: { total: number; idle: number; waiting: number; max: number }
  /** From starting the transaction to the first rows of each statement. */
  executeMs: number
  /** Reading the rest of the rows. */
  readMs: number
  /** Turning the rows into objects. */
  convertMs: number
}

export const emptyTiming = (): QueryTiming => ({ acquireMs: 0, connected: false, newConnection: false, pool: { total: 0, idle: 0, waiting: 0, max: 0 },
  executeMs: 0, readMs: 0, convertMs: 0 })

/** Failures per pool since it was created, for the monitor: no free connection in time, connection failures, timeouts. */
export interface PoolCounters { busy: number; connectFailures: number; queryTimeouts: number }
const counters = new WeakMap<pg.Pool, PoolCounters>()
export const poolCounters = (pool: pg.Pool): PoolCounters => counters.get(pool) ?? { busy: 0, connectFailures: 0, queryTimeouts: 0 }
function count(pool: pg.Pool, key: keyof PoolCounters) {
  const entry = counters.get(pool) ?? { busy: 0, connectFailures: 0, queryTimeouts: 0 }
  entry[key]++
  counters.set(pool, entry)
}

/** Connections already handed out once; a client not in it was opened for this query. */
const opened = new WeakSet<pg.PoolClient>()

/** Rows as objects; a large result is converted in slices so that other requests are served in between. */
async function objects(result: RawResult, timing?: QueryTiming): Promise<QueryResult> {
  const rows: Record<string, Json>[] = []
  for (let start = 0; start < result.rows.length; start += 5000) {
    if (start) await pause()
    const started = performance.now()
    const end = Math.min(start + 5000, result.rows.length)
    for (let index = start; index < end; index++) {
      const row = result.rows[index]
      rows.push(Object.fromEntries(result.columns.map((name, i) => [name, row[i]])))
      // Converted rows are let go at once, so the raw and the converted result are not both held in full.
      result.rows[index] = undefined as never
    }
    if (timing) timing.convertMs += performance.now() - started
  }
  return { rows, truncated: result.truncated, columns: result.columns }
}

/** Runs one read-only statement and returns at most maxRows rows. */
export async function runQuery(pool: pg.Pool, text: string, values: (string | null)[],
                               options: { timeoutSeconds: number; maxRows: number }, timing?: QueryTiming, signal?: AbortSignal): Promise<QueryResult> {
  const [result] = await runStatements(pool, [{ text, values, maxRows: options.maxRows }], options.timeoutSeconds, timing, signal)
  return result
}

/**
 * Runs statements in one read-only transaction; with several, they all see the same snapshot. When signal aborts (every
 * caller has gone), the statement is cancelled in the database too and the call fails with 499.
 */
export async function runStatements(pool: pg.Pool, statements: Statement[], timeoutSeconds: number, timing?: QueryTiming,
                                    signal?: AbortSignal): Promise<QueryResult[]> {
  if (signal?.aborted) throw new SourceError(499, '调用方已断开', 'aborted before start')
  let client: pg.PoolClient
  const asked = performance.now()
  if (timing) timing.pool = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max ?? 10 }
  try {
    client = await pool.connect()
    if (timing) {
      timing.acquireMs += performance.now() - asked
      timing.connected = true
      timing.newConnection ||= !opened.has(client)
    }
    opened.add(client)
  } catch (error) {
    // Every connection of the data source stayed busy for the whole wait: the database is reachable, just saturated.
    if ((error as Error).message === POOL_WAIT_TIMEOUT) {
      count(pool, 'busy')
      throw new SourceError(503, '数据源连接繁忙，请稍后重试', POOL_WAIT_TIMEOUT)
    }
    count(pool, 'connectFailures')
    throw sourceError(error)
  }
  // The pool stops listening for errors on a connection it lends out; a connection dropped mid-query (server
  // restart, terminated backend) would otherwise emit an unhandled 'error' and end the process. The query fails anyway.
  const dropped = () => {}
  client.on('error', dropped)
  let aborted = false
  let cancelling: Promise<void> | undefined
  const onAbort = () => {
    aborted = true
    // The pool keeps the password as a property a spread does not copy.
    const options = pool.options as pg.ClientConfig
    cancelling = cancelBackend({ ...options, password: options.password }, (client as unknown as { processID?: number }).processID)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  let broken = false
  let timer: NodeJS.Timeout | undefined
  // Backstop for a hung network, covering every round trip: the server-side timeout normally fires first.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SourceError(504, '数据源查询超时', 'client deadline')),
      timeoutSeconds * 1000 * statements.length + 5000)
  })
  deadline.catch(() => {})
  const bounded = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => {})
    return Promise.race([work, deadline])
  }
  const results: RawResult[] = []
  try {
    if (signal?.aborted) throw new SourceError(499, '调用方已断开', 'aborted while waiting for a connection')
    const started = performance.now()
    await bounded(client.query(statements.length > 1 ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN READ ONLY'))
    await bounded(client.query(`SET LOCAL statement_timeout = ${timeoutSeconds * 1000}`))
    if (timing) timing.executeMs += performance.now() - started
    for (const statement of statements) results.push(await readStatement(client, statement, bounded, timing))
  } catch (error) {
    // PostgreSQL errors leave the connection usable; network failures and our deadline do not.
    const fromServer = /^[0-9A-Z]{5}$/.test(String((error as { code?: unknown }).code ?? ''))
    broken = (error instanceof SourceError && error.status !== 499) || (!fromServer && !(error instanceof HttpError))
    if (aborted) throw new SourceError(499, '调用方已断开', String((error as Error).message ?? error))
    const failure = sourceError(error)
    if (failure.status === 504) count(pool, 'queryTimeouts')
    throw failure
  } finally {
    signal?.removeEventListener('abort', onAbort)
    // The cancel request goes over a connection of its own. A connection it was sent to is closed, not reused: the
    // cancel may reach it after its statement ended and must not cancel the next caller's. Closing it ends the
    // transaction; the cancel is awaited first, so that it cannot reach another session given the same process ID.
    if (cancelling) await cancelling
    if (!broken && !cancelling) await bounded(client.query('ROLLBACK')).catch(() => { broken = true })
    clearTimeout(timer)
    client.off('error', dropped)
    client.release(broken || cancelling !== undefined)
  }
  // Converted after the connection is back in the pool.
  const converted: QueryResult[] = []
  for (const result of results) converted.push(await objects(result, timing))
  return converted
}

async function readStatement(client: pg.PoolClient, statement: Statement,
                             bounded: <T>(work: Promise<T>) => Promise<T>, timing?: QueryTiming): Promise<RawResult> {
  const cursor = client.query(new Cursor(statement.text, statement.values, { rowMode: 'array', types: typeParsers }))
  // Fetched in batches: asking for every row at once lets the server stream the whole result, which is then
  // parsed in long bursts that hold up other requests.
  const rows: Json[][] = []
  let fields: { name: string }[] = []
  let started = performance.now()
  for (const wanted = statement.maxRows + 1; rows.length < wanted;) {
    const size = Math.min(READ_BATCH, wanted - rows.length)
    const batch = await bounded(new Promise<Json[][]>((resolve, reject) => cursor.read(size, (error, batch, result) => {
      if (error) return reject(error)
      fields = result.fields
      resolve(batch as Json[][])
    })))
    if (timing) {
      // The first batch arrives once the statement has run; the rest is reading.
      timing[rows.length ? 'readMs' : 'executeMs'] += performance.now() - started
      started = performance.now()
    }
    for (const row of batch) rows.push(row)
    if (batch.length < size) break
  }
  await bounded(cursor.close())
  if (timing) timing.readMs += performance.now() - started
  const names = fields.map(field => field.name)
  const duplicate = names.find((name, index) => names.indexOf(name) !== index)
  if (duplicate) throw new HttpError(400, `查询结果包含重复的列名 ${duplicate}`)
  return { columns: names, truncated: rows.length > statement.maxRows, rows: rows.slice(0, statement.maxRows) }
}

// ---- SQL APIs: statements written by the caller ----

export interface SqlColumn { name: string; type: string }
/** truncatedBy: the limit that cut the result short, the number of rows or the size. */
export interface SqlResult { columns: SqlColumn[]; rows: Json[][]; truncated: boolean; truncatedBy: 'rows' | 'bytes' | null; bytes: number }
export interface SqlReadLimits { maxRows: number; maxBytes: number; maxRowBytes: number }
export interface SqlFailure { sqlstate: string; message: string; detail: string | null; hint: string | null; position: number | null }

/** The database refused the caller's statement; the caller gets PostgreSQL's own report so that it can correct it. */
export class SqlError extends HttpError {
  readonly error: SqlFailure
  constructor(error: SqlFailure) {
    super(400, 'SQL 执行失败', 40002)
    this.error = error
  }
}

function sqlFailure(error: unknown, cancelled: 'timeout' | 'aborted' | undefined): HttpError {
  if (error instanceof HttpError) return error
  const e = error as { code?: string; message?: string; detail?: string; hint?: string; position?: string }
  const sqlState = e.code && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined
  // Cancelling for a caller that went away also ends the statement with 57014, so that case is decided first.
  if (cancelled === 'aborted') return new SourceError(499, '调用方已断开', String(e.message ?? error))
  if (cancelled === 'timeout' || sqlState === '57014') return new SourceError(504, '数据源查询超时', String(e.message ?? error))
  // Statement errors are the caller's to see; connection failures would tell it about the server instead.
  if (!sqlState || /^(08|28|3D|57P)/.test(sqlState)) return sourceError(error)
  return new SqlError({ sqlstate: sqlState, message: e.message ?? '', detail: e.detail ?? null, hint: e.hint ?? null,
    position: e.position ? Number(e.position) : null })
}

/**
 * Runs one statement on a connection of its own, closed afterwards, so nothing it changes in the session (settings,
 * advisory locks) outlives the call. The statement runs in a READ ONLY transaction under the session's statement
 * and lock timeouts. On the deadline or when the caller goes away, the statement is cancelled in the database too:
 * closing the socket alone would leave it running there.
 */
export async function runSql(config: pg.ClientConfig, sql: string,
                             options: SqlReadLimits & { timeoutSeconds: number; searchPath: string | null; signal?: AbortSignal }): Promise<SqlResult> {
  const client = new pg.Client({ ...config, statement_timeout: options.timeoutSeconds * 1000, lock_timeout: LOCK_TIMEOUT_MS,
    idle_in_transaction_session_timeout: (options.timeoutSeconds + 30) * 1000 })
  client.on('error', () => {}) // a dropped connection fails the query in progress
  let cancelled: 'timeout' | 'aborted' | undefined
  let connected = false
  const cancel = (reason: 'timeout' | 'aborted') => {
    if (cancelled) return
    cancelled = reason
    void cancelBackend(config, connected ? (client as unknown as { processID: number }).processID : undefined).finally(() => client.end().catch(() => {}))
  }
  const timer = setTimeout(() => cancel('timeout'), options.timeoutSeconds * 1000 + 5000)
  const onAbort = () => cancel('aborted')
  options.signal?.addEventListener('abort', onAbort)
  try {
    if (options.signal?.aborted) throw new SourceError(499, '调用方已断开', 'aborted before start')
    try {
      await client.connect()
    } catch (error) {
      throw cancelled ? sqlFailure(error, cancelled) : sourceError(error)
    }
    connected = true
    await client.query('BEGIN READ ONLY')
    if (options.searchPath) await client.query("SELECT set_config('search_path', $1, true)", [options.searchPath])
    const { rows, fields, truncatedBy, bytes } = await readAll(client, sql, options)
    // Type names as PostgreSQL writes them, with length and precision.
    const types = fields.length ? (await client.query(`SELECT format_type(t.oid, nullif(t.mod, -1)) AS name
      FROM unnest($1::oid[], $2::int[]) WITH ORDINALITY AS t(oid, mod, n) ORDER BY t.n`,
      [fields.map(field => field.dataTypeID), fields.map(field => field.dataTypeModifier)])).rows as { name: string }[] : []
    return { columns: fields.map((field, index) => ({ name: field.name, type: types[index].name })), rows,
      truncated: truncatedBy !== null, truncatedBy, bytes }
  } catch (error) {
    throw sqlFailure(error, cancelled)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    await client.end().catch(() => {})
  }
}

const LOCK_TIMEOUT_MS = 5000

/** The most rows fetched in one round trip, however small they are. */
const MAX_SQL_BATCH = 1000

/**
 * How many rows to fetch next. The driver holds a whole batch before any row in it can be measured, so the first
 * fetch takes only as many rows as fit in the result at the largest allowed row size (5 at 10 MB / 2 MB): even rows
 * that large then hold about the result limit. Later fetches take as many rows as the remaining size allows at the
 * average row size so far, plus the one that would cross it, so small rows come in large batches and large ones in
 * small batches. Rows much larger than the average can still make one batch overshoot; the row limit applies to
 * each row as soon as the batch is in.
 */
export function nextBatchSize(read: { rows: number; bytes: number }, { maxRows, maxBytes, maxRowBytes }: SqlReadLimits): number {
  const byRows = maxRows + 1 - read.rows
  const bySize = read.rows === 0
    ? Math.floor(maxBytes / maxRowBytes)
    : Math.floor((maxBytes - read.bytes) / (read.bytes / read.rows)) + 1
  return Math.max(1, Math.min(byRows, MAX_SQL_BATCH, bySize))
}
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024 * 10) / 10} MB`

/**
 * Reads rows until the statement ends or a limit is reached. Each row's size is its JSON in the response; a result
 * that would grow past maxBytes stops before that row, a single row larger than maxRowBytes fails the call.
 */
async function readAll(client: pg.Client, sql: string, limits: SqlReadLimits) {
  const { maxRows, maxBytes, maxRowBytes } = limits
  const cursor = client.query(new Cursor(sql, [], { rowMode: 'array', types: typeParsers }))
  const rows: Json[][] = []
  let fields: { name: string; dataTypeID: number; dataTypeModifier: number }[] = []
  let bytes = 0
  let truncatedBy: SqlResult['truncatedBy'] = null
  reading: for (;;) {
    const size = nextBatchSize({ rows: rows.length, bytes }, limits)
    const batch = await new Promise<Json[][]>((resolve, reject) => cursor.read(size, (error, batch, result) => {
      if (error) return reject(error)
      fields = result.fields
      resolve(batch as Json[][])
    }))
    for (const row of batch) {
      if (rows.length === maxRows) {
        truncatedBy = 'rows'
        break reading
      }
      const rowBytes = Buffer.byteLength(stringify(row))
      if (rowBytes > maxRowBytes) {
        throw new HttpError(422, `第 ${rows.length + 1} 行有 ${megabytes(rowBytes)}，超过单行上限 ${megabytes(maxRowBytes)}；请只查询需要的列，或用 left()、substring() 截取长字段`)
      }
      if (bytes + rowBytes > maxBytes) {
        truncatedBy = 'bytes'
        break reading
      }
      bytes += rowBytes
      rows.push(row)
    }
    if (batch.length < size) break
  }
  await cursor.close()
  return { rows, fields, truncatedBy, bytes }
}

/** Asks the server to stop a statement, from a second connection of the same account. */
async function cancelBackend(config: pg.ClientConfig, pid: number | undefined) {
  if (!pid) return
  const canceller = new pg.Client({ ...config, application_name: 'databridge-cancel' })
  canceller.on('error', () => {})
  try {
    await canceller.connect()
    await canceller.query('SELECT pg_cancel_backend($1)', [pid])
  } catch {
    // The statement then ends with the connection or at its statement timeout.
  } finally {
    await canceller.end().catch(() => {})
  }
}
