import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { AUTH_PREVIEW_BYTES } from './auth-diagnostics.ts'
import { HttpError } from './errors.ts'
import { parse, type JsonObject } from './json.ts'
import { filterKey, indexType, NULL_KEY, rowMatches, rowText, type RowFilter } from './row-data.ts'
import type { Field } from './values.ts'

// Reads stored rows on a separate thread with its own read-only connection, so scanning and serialising
// large tables never blocks request handling. Each task runs in one read transaction and therefore sees
// a single committed generation, even while a sync writes the next one.

export interface OpenTask {
  kind: 'open'; apiId: number; filters: RowFilter[]; maxRows: number; page?: number; pageSize?: number
}
/**
 * For each filter, a generation's index entries in index order and whether any row has the field. Entries are UTF-8
 * lines "value\0row key\n" in one buffer per filter, handed over without copying: a million strings as one message
 * would hold the main thread up while it reads them. Filter keys and row keys never contain \0 or \n (JSON and hex).
 */
export interface KeysTask { kind: 'keys'; apiId: number; generation: number; filters: { name: string; field: Field }[] }
export interface KeysResult { rows: number; entries: Uint8Array[]; present: boolean[] }
/** chunks hold the JSON rows of the data array, comma separated; preview holds the first rows for the call log. */
export interface OpenResult { chunks: Uint8Array[]; count: number; total?: number; preview: string[] }
export interface ListTask { kind: 'list'; apiId: number; page: number; pageSize: number; search: string }
export interface ListResult {
  items: { key: string; version: number; sorted: boolean; position: number; remark: string; data: string }[]
  total: number; allTotal: number
}
export type RowTask = OpenTask | ListTask | KeysTask

const ORDER = 'ORDER BY r.sort IS NULL, r.sort, r.position'
const CHUNK_CHARS = 1 << 20

const db = new DatabaseSync((workerData as { dbFile: string }).dbFile, { readOnly: true })
db.exec('PRAGMA busy_timeout = 5000')

function read<T>(fn: () => T): T {
  db.exec('BEGIN')
  try {
    return fn()
  } finally {
    db.exec('COMMIT')
  }
}

function state(apiId: number) {
  const row = db.prepare('SELECT row_generation AS generation FROM api WHERE id = ?').get(apiId) as { generation: number } | undefined
  if (!row) throw new HttpError(404, 'API 不存在')
  return row
}

/** The status of each index of a generation, by field name and type. */
function indexes(apiId: number, generation: number): Map<string, string> {
  const rows = db.prepare('SELECT name, type, status FROM api_row_index WHERE api_id = ? AND generation = ?').all(apiId, generation) as
    { name: string; type: string; status: string }[]
  return new Map(rows.map(row => [`${row.name}\u0000${row.type}`, row.status]))
}

/** The rows of a generation that match every filter, found through the filter index from its most selective filter. */
function matching(apiId: number, generation: number, filters: RowFilter[]) {
  if (!filters.length) {
    const from = 'FROM api_row r WHERE r.api_id = ? AND r.generation = ?'
    return { rows: from, count: from, args: [apiId, generation] }
  }
  const size = (filter: RowFilter) => Number(db.prepare(`SELECT count(*) AS n FROM api_row_filter
    WHERE api_id = ? AND generation = ? AND name = ? AND type = ? AND value = ?`).get(apiId, generation, filter.name, indexType(filter.field), filter.key)!.n)
  const sizes = new Map(filters.length > 1 ? filters.map(filter => [filter, size(filter)]) : [])
  const [first, ...rest] = [...filters].sort((a, b) => (sizes.get(a) ?? 0) - (sizes.get(b) ?? 0))
  const where = ['f0.api_id = ? AND f0.generation = ? AND f0.name = ? AND f0.type = ? AND f0.value = ?', ...rest.map(() =>
    `EXISTS (SELECT 1 FROM api_row_filter f WHERE f.api_id = f0.api_id AND f.generation = f0.generation
      AND f.name = ? AND f.type = ? AND f.value = ? AND f.row_key = f0.row_key)`)].join(' AND ')
  return {
    rows: `FROM api_row_filter f0 CROSS JOIN api_row r ON r.api_id = f0.api_id AND r.generation = f0.generation
      AND r.row_key = f0.row_key WHERE ${where}`,
    count: `FROM api_row_filter f0 WHERE ${where}`,
    args: [apiId, generation, first.name, indexType(first.field), first.key, ...rest.flatMap(filter => [filter.name, indexType(filter.field), filter.key])],
  }
}

/** Collects row JSON into UTF-8 chunks that are transferred, not copied, to the main thread. */
class Output {
  readonly chunks: Uint8Array[] = []
  readonly preview: string[] = []
  count = 0
  private text = ''
  private previewSize = 0
  private readonly encoder = new TextEncoder()

  add(data: string, remark: string) {
    const row = rowText(data, remark)
    // Twice the preview size, so the main thread's own measure of the rows never runs short.
    if (this.previewSize < 2 * AUTH_PREVIEW_BYTES) {
      this.preview.push(row)
      this.previewSize += row.length
    }
    this.text += (this.count ? ',' : '') + row
    this.count++
    if (this.text.length >= CHUNK_CHARS) this.flush()
  }

  flush() {
    if (this.text) this.chunks.push(this.encoder.encode(this.text))
    this.text = ''
  }
}

function open(task: OpenTask): OpenResult {
  return read(() => {
    const { generation } = state(task.apiId)
    const paged = task.page !== undefined && task.pageSize !== undefined
    const offset = paged ? (task.page! - 1) * task.pageSize! : 0
    const tooMany = () => new HttpError(422, `查询结果超过最大行数 ${task.maxRows}`)
    const output = new Output()
    let total: number | undefined
    // Filters with a complete index are answered from it; the others by comparing the rows found.
    const status = indexes(task.apiId, generation)
    const indexed: RowFilter[] = [], compared: RowFilter[] = []
    for (const filter of task.filters) {
      const index = status.get(`${filter.name}\u0000${indexType(filter.field)}`)
      if (index === 'READY') indexed.push(filter)
      // No row of the snapshot has the field, so every row has the empty key: an empty filter keeps them all, any other none.
      else if (index === 'NEEDS_SYNC') {
        if (filter.key !== NULL_KEY) return { chunks: [], count: 0, total: paged ? 0 : undefined, preview: [] }
      } else compared.push(filter)
    }
    const query = matching(task.apiId, generation, indexed)
    if (!compared.length) {
      if (paged) total = Number(db.prepare(`SELECT count(*) AS n ${query.count}`).get(...query.args)!.n)
      const rows = db.prepare(`SELECT r.data, r.remark ${query.rows} ${ORDER} LIMIT ? OFFSET ?`)
        .iterate(...query.args, paged ? task.pageSize! : task.maxRows + 1, offset) as Iterable<{ data: string; remark: string }>
      for (const row of rows) {
        if (!paged && output.count === task.maxRows) throw tooMany()
        output.add(row.data, row.remark)
      }
    } else {
      // An index is still being built after a filter change: compare the rows the complete indexes leave.
      let matched = 0
      const rows = db.prepare(`SELECT r.data, r.remark ${query.rows} ${ORDER}`).iterate(...query.args) as Iterable<{ data: string; remark: string }>
      for (const row of rows) {
        if (!rowMatches(parse(row.data) as JsonObject, compared)) continue
        if (!paged && matched === task.maxRows) throw tooMany()
        if (matched >= offset && (!paged || output.count < task.pageSize!)) output.add(row.data, row.remark)
        matched++
      }
      if (paged) total = matched
    }
    output.flush()
    return { chunks: output.chunks, count: output.count, total, preview: output.preview }
  })
}

/** Reads a generation's rows and works out their index entries, sorted, for an index build on the main thread. */
function keys(task: KeysTask): KeysResult {
  const rowKeys: string[] = []
  const values: string[][] = task.filters.map(() => [])
  const present = task.filters.map(() => false)
  read(() => {
    const rows = db.prepare('SELECT row_key, data FROM api_row WHERE api_id = ? AND generation = ? ORDER BY row_key')
      .iterate(task.apiId, task.generation) as Iterable<{ row_key: string; data: string }>
    for (const row of rows) {
      const data = parse(row.data) as JsonObject
      rowKeys.push(row.row_key)
      task.filters.forEach((filter, index) => {
        const has = Object.hasOwn(data, filter.name)
        if (has) present[index] = true
        values[index].push(filterKey(has ? data[filter.name] : undefined, filter.field))
      })
    }
  })
  // Written straight into one buffer per filter: building the lines as strings first took several times the memory.
  const entries = values.map((column, filter) => {
    // Row keys are in order already, so a stable sort by value gives (value, row key) order.
    const order = Array.from(column.keys()).sort((a, b) => column[a] < column[b] ? -1 : column[a] > column[b] ? 1 : 0)
    let size = 0
    for (let index = 0; index < column.length; index++) size += Buffer.byteLength(column[index]) + Buffer.byteLength(rowKeys[index]) + 2
    const buffer = Buffer.from(new ArrayBuffer(size))
    let offset = 0
    for (const index of order) {
      offset += buffer.write(column[index], offset)
      buffer[offset++] = 0
      offset += buffer.write(rowKeys[index], offset)
      buffer[offset++] = 10
    }
    values[filter] = []
    return new Uint8Array(buffer.buffer)
  })
  return { rows: rowKeys.length, entries, present }
}

function list(task: ListTask): ListResult {
  return read(() => {
    const { generation } = state(task.apiId)
    const offset = (task.page - 1) * task.pageSize
    const allTotal = Number(db.prepare('SELECT count(*) AS n FROM api_row WHERE api_id = ? AND generation = ?').get(task.apiId, generation)!.n)
    type Stored = { row_key: string; data: string; remark: string; version: number; sort: number | null; position: number }
    const item = (row: Stored, position: number) =>
      ({ key: row.row_key, version: row.version, sorted: row.sort !== null, position, remark: row.remark, data: row.data })
    if (!task.search) {
      const rows = db.prepare(`SELECT r.row_key, r.data, r.remark, r.version, r.sort FROM api_row r
        WHERE r.api_id = ? AND r.generation = ? ${ORDER} LIMIT ? OFFSET ?`).all(task.apiId, generation, task.pageSize, offset) as Stored[]
      return { items: rows.map((row, index) => item(row, offset + index + 1)), total: allTotal, allTotal }
    }
    // Numbers and booleans as they are stored and shown: value has them as floating point, 1 and 0.
    const pattern = `%${task.search.replace(/[\\%_]/g, '\\$&')}%`
    const sql = `WITH ordered AS (
      SELECT row_key, data, remark, version, sort, row_number() OVER (ORDER BY sort IS NULL, sort, position) AS position
      FROM api_row WHERE api_id = ? AND generation = ?
    ) SELECT * FROM ordered WHERE EXISTS (SELECT 1 FROM json_each(ordered.data) WHERE CASE type
      WHEN 'integer' THEN ordered.data -> fullkey WHEN 'real' THEN ordered.data -> fullkey
      WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(value AS TEXT) END LIKE ? ESCAPE '\\') OR remark LIKE ? ESCAPE '\\'`
    const args = [task.apiId, generation, pattern, pattern]
    const total = Number(db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(...args)!.n)
    const rows = db.prepare(`${sql} ORDER BY position LIMIT ? OFFSET ?`).all(...args, task.pageSize, offset) as Stored[]
    return { items: rows.map(row => item(row, row.position)), total, allTotal }
  })
}

parentPort!.on('message', (task: RowTask) => {
  try {
    if (task.kind === 'open') {
      const result = open(task)
      parentPort!.postMessage({ result }, result.chunks.map(chunk => chunk.buffer as ArrayBuffer))
    } else if (task.kind === 'keys') {
      const result = keys(task)
      parentPort!.postMessage({ result }, result.entries.map(entries => entries.buffer as ArrayBuffer))
    } else {
      parentPort!.postMessage({ result: list(task) })
    }
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('Stored row read failed:', error)
    parentPort!.postMessage({ error: error instanceof HttpError
      ? { status: error.status, message: error.message } : { status: 500, message: '服务器内部错误' } })
  }
})
