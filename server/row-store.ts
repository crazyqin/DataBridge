import { availableParallelism } from 'node:os'
import type { StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { writePause, type WriteStats } from './checkpoint.ts'
import { transaction, type Db } from './db.ts'
import { HttpError } from './errors.ts'
import { parse, type JsonObject } from './json.ts'
import { filterKey, indexType } from './row-data.ts'
import type { KeysResult, KeysTask, ListResult, ListTask, OpenResult, OpenTask, RowTask } from './row-worker.ts'
import type { Field } from './values.ts'

// Stored rows are versioned by generation. A sync writes a complete new generation in short transactions
// and then switches api.row_generation to it, so neither readers nor other writers wait for a large snapshot;
// superseded generations are deleted in the background.
//
// api_row_filter holds each row's comparison key for a filter field, per generation, field and type (a changed type
// gives other keys). api_row_index says which of those indexes calls may use: READY ones are complete. Calls compare
// rows themselves for a filter without a READY index, so a filter change never gives wrong results while the index
// is built. The index of a field is built on its own, from the current generation's rows, without copying them.

export interface IndexedApi { id: number; fields: Field[]; filters: string[] }

/** A filter field's index; see indexType. */
export interface IndexSpec { name: string; type: string }
/**
 * READY: complete. BUILDING: being written. NEEDS_SYNC: no row of the snapshot has the field, so there is nothing to
 * index; calls are answered without one, and the next sync builds it. FAILED: a build failed (error says why).
 * RETIRED: the field is no longer a filter; its keys are being removed.
 */
export type IndexStatus = 'READY' | 'BUILDING' | 'NEEDS_SYNC' | 'FAILED' | 'RETIRED'
export interface IndexState extends IndexSpec {
  status: IndexStatus | 'MISSING'; rows: number; built: number; startedAt: string | null; finishedAt: string | null; error: string | null
}

export const specsOf = (api: IndexedApi): IndexSpec[] =>
  api.filters.map(name => ({ name, type: indexType(api.fields.find(field => field.name === name)) }))
const specKey = (spec: IndexSpec) => `${spec.name}\u0000${spec.type}`

const READERS = Math.max(1, Math.min(4, availableParallelism() - 1))
const READER_IDLE_MS = 60_000

export const pause = () => new Promise<void>(resolve => setImmediate(resolve))

export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/**
 * Sizes write transactions to take about TARGET_MS, so log writes and other requests are not held up. The cost
 * per row varies a lot: appending in index order is cheap, while index entries in random order touch a page each.
 */
class Batch {
  private static readonly TARGET_MS = 15
  size = 500
  /** How long the last transaction took, in milliseconds. */
  elapsed = 0

  run<T>(db: Db, work: (size: number) => T): T {
    const started = performance.now()
    const result = transaction(db, () => work(this.size))
    this.elapsed = performance.now() - started
    const factor = Math.min(2, Math.max(0.5, Batch.TARGET_MS / Math.max(this.elapsed, 1)))
    this.size = Math.round(Math.min(20_000, Math.max(50, this.size * factor)))
    return result
  }
}

/**
 * How a write of a generation is going: its stage, rows written, transactions, and where the time went (in
 * milliseconds): writing rows, building the filter index (sorting and writing its keys), and waiting for the
 * write-ahead log to be copied back.
 */
export interface WriteProgress extends WriteStats {
  stage: string
  written: number
  batches: number
  writeMs: number
  indexMs: number
}

export const emptyProgress = (stage: string): WriteProgress =>
  ({ stage, written: 0, batches: 0, writeMs: 0, indexMs: 0, waitMs: 0, walPeakBytes: 0 })

/** The indexes 0..count-1 in sorted order, sorted in slices so that a large snapshot never blocks requests for long. */
export async function sortedOrder(count: number, by: (a: number, b: number) => number): Promise<Uint32Array> {
  const RUN = 2048
  let order = new Uint32Array(count)
  for (let index = 0; index < count; index++) order[index] = index
  for (let start = 0; start < count; start += RUN) {
    order.subarray(start, start + RUN).sort(by)
    if (start % (RUN * 4) === 0) await pause()
  }
  // Bottom-up merge of the sorted runs.
  let merged = new Uint32Array(count)
  let steps = 0
  for (let width = RUN; width < count; width *= 2) {
    for (let left = 0; left < count; left += 2 * width) {
      const middle = Math.min(left + width, count), right = Math.min(left + 2 * width, count)
      let i = left, j = middle
      for (let k = left; k < right; k++) {
        merged[k] = j >= right || (i < middle && by(order[i], order[j]) <= 0) ? order[i++] : order[j++]
        if (++steps % 32_768 === 0) await pause()
      }
    }
    ;[order, merged] = [merged, order]
  }
  return order
}

/** The filter key of a row for each of the API's filters, in filter order. */
export function filterKeys(api: IndexedApi, row: JsonObject): string[] {
  return api.filters.map(name => filterKey(Object.hasOwn(row, name) ? row[name] : undefined, api.fields.find(field => field.name === name)!))
}

/** An index build stopped because it is no longer wanted as it was started. */
export class BuildCancelled extends HttpError {
  constructor() { super(409, '索引构建已取消') }
}

export class RowStore {
  private readonly db: Db
  private readonly reader: RowReader
  /** API id → generation being written by a sync. */
  private readonly building = new Map<number, number>()
  private readonly collecting = new Set<number>()
  private readonly collectAgain = new Set<number>()
  /** Who waits to hear that an API's old generations are gone. */
  private readonly cleaned = new Map<number, (() => void)[]>()
  /** Index builds running now, by API: the field being written and how far it got. */
  private readonly indexing = new Map<number, { spec: IndexSpec; built: number; rows: number }>()
  /** APIs whose manual order is being changed. */
  private readonly ordering = new Set<number>()
  private readonly statements = new Map<string, StatementSync>()
  private stopped = false

  constructor(db: Db, dbFile: string) {
    this.db = db
    this.reader = new RowReader(dbFile)
  }

  generation(apiId: number): number {
    const row = this.db.prepare('SELECT row_generation AS generation FROM api WHERE id = ?').get(apiId) as { generation: number } | undefined
    if (!row) throw new HttpError(404, 'API 不存在')
    return row.generation
  }

  /** Whether a sync is writing the API's next generation. */
  writing(apiId: number): boolean {
    return this.building.has(apiId)
  }

  /** The state of each configured filter's index for the current generation, with the progress of a running build. */
  indexState(api: IndexedApi): IndexState[] {
    const generation = this.generation(api.id)
    const rows = new Map((this.db.prepare(`SELECT name, type, status, rows, built, started_at AS startedAt, finished_at AS finishedAt, error
      FROM api_row_index WHERE api_id = ? AND generation = ?`).all(api.id, generation) as unknown as IndexState[]).map(row => [specKey(row), row]))
    const running = this.indexing.get(api.id)
    return specsOf(api).map(spec => {
      const row = rows.get(specKey(spec))
      const state: IndexState = row ?? { ...spec, status: 'MISSING', rows: 0, built: 0, startedAt: null, finishedAt: null, error: null }
      return running && specKey(running.spec) === specKey(spec) ? { ...state, built: running.built, rows: running.rows } : state
    })
  }

  open(task: Omit<OpenTask, 'kind'>): Promise<OpenResult> {
    return this.reader.run({ kind: 'open', ...task })
  }

  list(task: Omit<ListTask, 'kind'>): Promise<ListResult> {
    return this.reader.run({ kind: 'list', ...task })
  }

  /** Prepared once: the per-row paths run these thousands of times. */
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  // ---- filter index of manual data, which is edited row by row; these run inside the caller's transaction ----

  index(api: IndexedApi, generation: number, key: string, row: JsonObject) {
    const insert = this.statement('INSERT OR REPLACE INTO api_row_filter (api_id, generation, name, type, value, row_key) VALUES (?, ?, ?, ?, ?, ?)')
    const values = filterKeys(api, row)
    specsOf(api).forEach((spec, index) => insert.run(api.id, generation, spec.name, spec.type, values[index], key))
  }

  unindex(api: IndexedApi, generation: number, key: string) {
    const remove = this.statement('DELETE FROM api_row_filter WHERE api_id = ? AND generation = ? AND name = ? AND type = ? AND row_key = ?')
    for (const spec of specsOf(api)) remove.run(api.id, generation, spec.name, spec.type, key)
  }

  /** Rebuilds the index of the current generation in place, for manual data. */
  reindexInPlace(api: IndexedApi) {
    const generation = this.generation(api.id)
    this.db.prepare('DELETE FROM api_row_filter WHERE api_id = ? AND generation = ?').run(api.id, generation)
    const rows = this.db.prepare('SELECT row_key, data FROM api_row WHERE api_id = ? AND generation = ?').iterate(api.id, generation)
    let count = 0
    for (const row of rows as Iterable<{ row_key: string; data: string }>) {
      this.index(api, generation, row.row_key, parse(row.data) as JsonObject)
      count++
    }
    this.markReady(api, generation, count)
  }

  /** Records the generation's indexes as complete for the configured filters, and only those; inside a transaction. */
  private markReady(api: IndexedApi, generation: number, rows: number) {
    this.db.prepare('DELETE FROM api_row_index WHERE api_id = ? AND generation = ?').run(api.id, generation)
    const insert = this.db.prepare(`INSERT INTO api_row_index (api_id, generation, name, type, status, rows, built, finished_at)
      VALUES (?, ?, ?, ?, 'READY', ?, ?, ?)`)
    const time = new Date().toISOString()
    for (const spec of specsOf(api)) insert.run(api.id, generation, spec.name, spec.type, rows, rows, time)
  }

  /**
   * After a filter change: indexes of fields that are no longer filters are retired (their keys are removed in the
   * background); those still configured stay as they are. Runs inside the caller's transaction.
   */
  retire(api: IndexedApi) {
    const generation = this.generation(api.id)
    const wanted = new Set(specsOf(api).map(specKey))
    const update = this.db.prepare("UPDATE api_row_index SET status = 'RETIRED' WHERE api_id = ? AND generation = ? AND name = ? AND type = ?")
    for (const row of this.db.prepare('SELECT name, type FROM api_row_index WHERE api_id = ? AND generation = ?').all(api.id, generation) as unknown as IndexSpec[]) {
      if (!wanted.has(specKey(row))) update.run(api.id, generation, row.name, row.type)
    }
  }

  /**
   * The configured filters whose index the current generation lacks, or whose build failed when retryFailed. A filter
   * removed and configured again before its keys were all removed (RETIRED) is built again; the build fills in the gaps.
   */
  missing(api: IndexedApi, retryFailed: boolean): IndexSpec[] {
    return this.indexState(api).filter(state => state.status === 'MISSING' || state.status === 'RETIRED' || (retryFailed && state.status === 'FAILED'))
      .map(({ name, type }) => ({ name, type }))
  }

  /**
   * Builds the index of the given filters for the current generation, one field at a time, and makes each usable as
   * soon as it is complete. The row worker reads the rows and works out their keys; the keys are written here in
   * index order, in short transactions. Stops (throwing) when cancelled or when the generation or the filter
   * configuration changes; the fields left are marked retired, so those still configured are built by the next build
   * and the keys of the others are removed.
   */
  async buildIndexes(api: IndexedApi, specs: IndexSpec[], cancelled: () => boolean, progress = emptyProgress('index')) {
    if (!specs.length) return
    const generation = this.generation(api.id)
    const start = this.db.prepare(`INSERT OR REPLACE INTO api_row_index (api_id, generation, name, type, status, rows, built, started_at)
      VALUES (?, ?, ?, ?, 'BUILDING', 0, 0, ?)`)
    transaction(this.db, () => {
      for (const spec of specs) start.run(api.id, generation, spec.name, spec.type, new Date().toISOString())
    })
    const field = (spec: IndexSpec) => api.fields.find(item => item.name === spec.name)!
    const current = () => {
      const row = this.db.prepare('SELECT row_generation AS generation, filters, fields FROM api WHERE id = ?').get(api.id) as
        { generation: number; filters: string; fields: string } | undefined
      return row?.generation === generation ? specsOf({ id: api.id, filters: JSON.parse(row.filters), fields: JSON.parse(row.fields) }).map(specKey) : []
    }
    const check = (spec: IndexSpec) => {
      if (cancelled() || this.stopped || !current().includes(specKey(spec))) throw new BuildCancelled()
    }
    const finish = this.db.prepare(`UPDATE api_row_index SET status = ?, rows = ?, built = ?, finished_at = ?, error = ?
      WHERE api_id = ? AND generation = ? AND name = ? AND type = ? AND status = 'BUILDING'`)
    let keys: KeysResult
    try {
      keys = await this.reader.run<KeysResult>({ kind: 'keys', apiId: api.id, generation, filters: specs.map(spec => ({ name: spec.name, field: field(spec) })) })
    } catch (error) {
      for (const spec of specs) finish.run('FAILED', 0, 0, new Date().toISOString(), (error as Error).message, api.id, generation, spec.name, spec.type)
      throw error
    }
    const insert = this.statement('INSERT OR IGNORE INTO api_row_filter (api_id, generation, name, type, value, row_key) VALUES (?, ?, ?, ?, ?, ?)')
    const count = keys.rows
    for (const [index, spec] of specs.entries()) {
      try {
        check(spec)
        // No row has the field: the snapshot predates it. Calls need no index to answer for it (see the row worker).
        if (!keys.present[index]) {
          finish.run('NEEDS_SYNC', count, 0, new Date().toISOString(), null, api.id, generation, spec.name, spec.type)
          continue
        }
        const entries = Buffer.from(keys.entries[index].buffer, keys.entries[index].byteOffset, keys.entries[index].byteLength)
        const running = { spec, built: 0, rows: count }
        this.indexing.set(api.id, running)
        const batch = new Batch()
        for (let offset = 0; offset < entries.length;) {
          check(spec)
          let written = 0
          offset = batch.run(this.db, size => {
            let at = offset
            for (; written < size && at < entries.length; written++) {
              const end = entries.indexOf(10, at)
              const line = entries.toString('utf8', at, end)
              const split = line.indexOf('\u0000')
              insert.run(api.id, generation, spec.name, spec.type, line.slice(0, split), line.slice(split + 1))
              at = end + 1
            }
            return at
          })
          progress.indexMs += batch.elapsed
          progress.batches++
          running.built += written
          await writePause(this.db, progress)
        }
        check(spec)
        finish.run('READY', count, count, new Date().toISOString(), null, api.id, generation, spec.name, spec.type)
      } catch (error) {
        if (this.db.isOpen) {
          const status = error instanceof BuildCancelled ? 'RETIRED' : 'FAILED'
          const built = this.indexing.get(api.id)?.built ?? 0
          for (const left of specs.slice(index)) {
            finish.run(status, count, left === spec ? built : 0, new Date().toISOString(), (error as Error).message, api.id, generation, left.name, left.type)
          }
        }
        throw error
      } finally {
        this.indexing.delete(api.id)
      }
    }
  }

  // ---- manual order ----
  //
  // sort orders the rows of a snapshot before their position in the source. A row moves by taking a number between
  // its new neighbours, so a move writes one row however large the snapshot is. Numbering all rows, for the first
  // move and when the numbers between two neighbours are used up, takes short transactions that each leave the order
  // as it was.

  /** Runs a change of the order: one at a time per API, given up when a sync starts writing or switches the rows. */
  private async reorder(apiId: number, work: (generation: number, step: <T>(write: (size: number) => T) => Promise<T>) => Promise<void>) {
    if (this.ordering.has(apiId)) throw new HttpError(409, '正在调整排序，请稍后再试')
    this.ordering.add(apiId)
    try {
      const generation = this.generation(apiId), batch = new Batch()
      await work(generation, async write => {
        if (this.stopped) throw new HttpError(503, '服务正在关闭')
        if (this.building.has(apiId) || this.generation(apiId) !== generation) throw new HttpError(409, '数据正在同步，请稍后再试')
        const result = batch.run(this.db, write)
        await writePause(this.db)
        return result
      })
    } finally {
      this.ordering.delete(apiId)
    }
  }

  /** Moves a row to a 1-based position among all rows of the current generation. */
  move(apiId: number, key: string, position: number) {
    return this.reorder(apiId, async (generation, step) => {
      const rows = 'FROM api_row WHERE api_id = ? AND generation = ?'
      const row = this.db.prepare(`SELECT rowid AS id ${rows} AND row_key = ?`).get(apiId, generation, key) as { id: number } | undefined
      if (!row) throw new HttpError(404, '记录不存在')
      const set = this.db.prepare('UPDATE api_row SET sort = ? WHERE rowid = ?')
      const last = this.db.prepare(`SELECT sort ${rows} AND (sort IS NULL) = 0 ORDER BY sort DESC LIMIT 1`)
      const unnumbered = this.db.prepare(`SELECT rowid AS id ${rows} AND (sort IS NULL) = 1 ORDER BY sort, position LIMIT ?`)
      // Rows without a number come last, in source order: numbering them in that order changes nothing.
      while (await step(size => {
        const found = unnumbered.all(apiId, generation, size) as { id: number }[]
        let number = Math.floor((last.get(apiId, generation) as { sort: number } | undefined)?.sort ?? 0)
        for (const { id } of found) set.run(++number, id)
        return found.length === size
      }));
      const others = Number((this.db.prepare(`SELECT count(*) AS n ${rows}`).get(apiId, generation) as { n: number }).n) - 1
      const before = Math.min(Math.max(position, 1) - 1, others)
      const neighbours = this.db.prepare(`SELECT sort ${rows} AND rowid != ? ORDER BY sort IS NULL, sort, position LIMIT 2 OFFSET ?`)
      const place = () => step(() => {
        const found = (neighbours.all(apiId, generation, row.id, Math.max(before - 1, 0)) as { sort: number }[]).map(item => item.sort)
        const [low, high] = before === 0 ? [undefined, found[0]] : found
        const number = low === undefined ? (high ?? 1) - 1 : high === undefined ? low + 1 : (low + high) / 2
        if (number === low || number === high) return false
        set.run(number, row.id)
        return true
      })
      if (await place()) return
      // No number is left between the neighbours: whole numbers again, below all present ones and from the first row on.
      const first = (this.db.prepare(`SELECT sort ${rows} AND (sort IS NULL) = 0 ORDER BY sort LIMIT 1`).get(apiId, generation) as { sort: number }).sort
      const next = this.db.prepare(`SELECT rowid AS id ${rows} AND (sort IS NULL) = 0 AND sort >= ? ORDER BY sort, position LIMIT ?`)
      let number = Math.floor(first) - others - 1
      while (await step(size => {
        const found = next.all(apiId, generation, first, size) as { id: number }[]
        for (const { id } of found) set.run(number++, id)
        return found.length === size
      }));
      await place()
    })
  }

  /** Puts the rows back in source order. */
  resetOrder(apiId: number) {
    return this.reorder(apiId, async (generation, step) => {
      const clear = this.db.prepare(`UPDATE api_row SET sort = NULL WHERE rowid IN (SELECT rowid FROM api_row
        WHERE api_id = ? AND generation = ? AND (sort IS NULL) = 0 ORDER BY sort DESC LIMIT ?)`)
      while (await step(size => Number(clear.run(apiId, generation, size).changes) === size));
    })
  }

  // ---- generations ----

  private nextGeneration(apiId: number): number {
    const used = (table: string) => (this.db.prepare(`SELECT max(generation) AS n FROM ${table} WHERE api_id = ?`).get(apiId) as { n: number | null }).n ?? 0
    return Math.max(this.generation(apiId), used('api_row'), used('api_row_filter'), used('api_row_index')) + 1
  }

  /** Switches to an empty generation, e.g. when an API changes mode; runs inside the caller's transaction. */
  clear(api: IndexedApi) {
    const generation = this.nextGeneration(api.id)
    this.db.prepare('UPDATE api SET row_generation = ? WHERE id = ?').run(generation, api.id)
    this.markReady(api, generation, 0)
  }

  /**
   * Writes a new generation in short transactions and returns its number; calls see it only after switchTo.
   * keys holds each row's key and values[f][row] the row's key for filter f. writeRows inserts rows [start, end)
   * in key order, the filter keys are written here in index order: in random order every transaction would
   * rewrite pages all over the indexes. check runs before every transaction and throws to abandon the write.
   * Call finish afterwards in either case.
   */
  async write(api: IndexedApi, keys: string[], values: string[][], check: () => void,
              writeRows: (generation: number, start: number, end: number) => void, progress = emptyProgress('write')): Promise<number> {
    if (this.building.has(api.id)) throw new HttpError(409, '该 API 的数据正在写入，请稍后再试')
    const generation = this.nextGeneration(api.id)
    this.building.set(api.id, generation)
    try {
      const count = keys.length
      const batch = new Batch()
      const chunks = async (write: (start: number, end: number) => void, rows: boolean) => {
        for (let start = 0; start < count;) {
          check()
          const end = batch.run(this.db, size => {
            const end = Math.min(start + size, count)
            write(start, end)
            return end
          })
          progress.batches++
          if (rows) {
            progress.writeMs += batch.elapsed
            progress.written += end - start
          } else {
            progress.indexMs += batch.elapsed
          }
          start = end
          await writePause(this.db, progress)
        }
      }
      const byKey = (a: number, b: number) => compare(keys[a], keys[b])
      progress.stage = 'write'
      await chunks((start, end) => writeRows(generation, start, end), true)
      progress.stage = 'index'
      const insert = this.statement('INSERT INTO api_row_filter (api_id, generation, name, type, value, row_key) VALUES (?, ?, ?, ?, ?, ?)')
      for (const [index, spec] of specsOf(api).entries()) {
        const column = values[index]
        const started = performance.now()
        const order = await sortedOrder(count, (a, b) => compare(column[a], column[b]) || byKey(a, b))
        progress.indexMs += performance.now() - started
        await chunks((start, end) => {
          for (let k = start; k < end; k++) insert.run(api.id, generation, spec.name, spec.type, column[order[k]], keys[order[k]])
        }, false)
      }
      check()
      return generation
    } catch (error) {
      this.finish(api.id)
      throw error
    }
  }

  /** Makes a written generation current with its indexes; runs inside the caller's transaction, together with its checks. */
  switchTo(api: IndexedApi, generation: number, rows: number) {
    this.db.prepare('UPDATE api SET row_generation = ? WHERE id = ?').run(generation, api.id)
    this.markReady(api, generation, rows)
  }

  /**
   * Ends a write, whether it was switched in or abandoned, and removes the generations no longer used. cleaned is told
   * how long the removal took once it is done.
   */
  finish(apiId: number, cleaned?: (ms: number) => void) {
    this.building.delete(apiId)
    this.collect(apiId, cleaned)
  }

  /**
   * Deletes, a chunk at a time, generations other than the current one and the one being written, and the keys of
   * retired indexes.
   */
  collect(apiId: number, cleaned?: (ms: number) => void) {
    if (this.stopped) return
    if (cleaned) {
      const started = performance.now()
      this.cleaned.set(apiId, [...this.cleaned.get(apiId) ?? [], () => cleaned(performance.now() - started)])
    }
    if (this.collecting.has(apiId)) {
      this.collectAgain.add(apiId)
      return
    }
    this.collecting.add(apiId)
    // One generation at a time in key order, the order it was written in: that keeps the deletes
    // sequential in the table and the key index.
    const find = (table: string) => this.db.prepare(`SELECT generation FROM ${table} WHERE api_id = ? AND generation >= ? AND generation < ? LIMIT 1`)
    const garbage = [find('api_row'), find('api_row_filter'), find('api_row_index')]
    const rows = this.db.prepare(`DELETE FROM api_row WHERE rowid IN (SELECT rowid FROM api_row
      WHERE api_id = ? AND generation = ? ORDER BY row_key LIMIT ?)`)
    const keys = this.db.prepare(`DELETE FROM api_row_filter WHERE (api_id, generation, name, type, value, row_key) IN (
      SELECT api_id, generation, name, type, value, row_key FROM api_row_filter WHERE api_id = ? AND generation = ? LIMIT ?)`)
    const states = this.db.prepare('DELETE FROM api_row_index WHERE api_id = ?1 AND generation = ?2 AND NOT EXISTS (SELECT 1 FROM api_row WHERE api_id = ?1 AND generation = ?2)')
    const retired = this.db.prepare("SELECT generation, name, type FROM api_row_index WHERE api_id = ? AND status = 'RETIRED' LIMIT 1")
    const retiredKeys = this.db.prepare(`DELETE FROM api_row_filter WHERE (api_id, generation, name, type, value, row_key) IN (
      SELECT api_id, generation, name, type, value, row_key FROM api_row_filter WHERE api_id = ? AND generation = ? AND name = ? AND type = ? LIMIT ?)`)
    const retiredState = this.db.prepare("DELETE FROM api_row_index WHERE api_id = ? AND generation = ? AND name = ? AND type = ? AND status = 'RETIRED'")
    const batch = new Batch()
    // The first chunk runs at once, so small leftovers are gone before the caller continues.
    const step = (): boolean => {
      const current = this.db.prepare('SELECT row_generation AS generation FROM api WHERE id = ?').get(apiId) as { generation: number } | undefined
      if (!current) return false // a deleted API's rows were removed with it
      // New generations are numbered above every existing one, so leftovers lie below the one being written.
      const ranges = [[0, current.generation], [current.generation + 1, this.building.get(apiId) ?? Number.MAX_SAFE_INTEGER]]
      const generation = ranges.flatMap(([low, high]) => garbage.map(query => query.get(apiId, low, high) as { generation: number } | undefined))
        .find(row => row !== undefined)?.generation
      if (generation !== undefined) {
        batch.run(this.db, size => {
          rows.run(apiId, generation, size)
          if (keys.run(apiId, generation, size * 2).changes === 0) states.run(apiId, generation)
        })
        return true
      }
      const index = retired.get(apiId) as (IndexSpec & { generation: number }) | undefined
      if (!index) return false
      batch.run(this.db, size => {
        if (retiredKeys.run(apiId, index.generation, index.name, index.type, size * 2).changes === 0) {
          retiredState.run(apiId, index.generation, index.name, index.type)
        }
      })
      return true
    }
    const done = () => {
      this.collecting.delete(apiId)
      if (this.collectAgain.delete(apiId)) return this.collect(apiId)
      for (const report of this.cleaned.get(apiId) ?? []) report()
      this.cleaned.delete(apiId)
    }
    const run = async () => {
      try {
        while (!this.stopped && this.db.isOpen && step()) await writePause(this.db)
      } catch (error) {
        if (!this.db.isOpen) return
        console.error(`Removing old rows of API ${apiId} failed:`, error)
        // A long log or a full disk passes; the rows are removed later, and at the latest at the next start.
        setTimeout(() => this.collect(apiId), 60_000).unref()
      } finally {
        done()
      }
    }
    void run()
  }

  /** Index builds and removals of old data running now, for the monitor. */
  activity() {
    return {
      indexBuilds: [...this.indexing].map(([apiId, build]) => ({ apiId, field: build.spec.name, type: build.spec.type, built: build.built, rows: build.rows })),
      cleanups: [...this.collecting],
    }
  }

  /** Whether close has been called; background index builds stop at their next chunk. */
  get closed() {
    return this.stopped
  }

  async close() {
    this.stopped = true
    await this.reader.close()
  }
}

interface Job { task: RowTask; resolve: (value: never) => void; reject: (error: Error) => void }

/** A small pool of row workers, started on demand and stopped when idle; one task per worker at a time. */
class RowReader {
  private readonly dbFile: string
  private readonly workers = new Set<Worker>()
  private readonly idle: Worker[] = []
  private readonly running = new Map<Worker, Job>()
  private readonly idleTimers = new Map<Worker, NodeJS.Timeout>()
  private readonly ready = new WeakSet<Worker>()
  private readonly queue: Job[] = []
  private closed = false

  constructor(dbFile: string) {
    this.dbFile = dbFile
  }

  run<T>(task: RowTask): Promise<T> {
    if (this.closed) return Promise.reject(new HttpError(503, '服务正在关闭'))
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ task, resolve: resolve as (value: never) => void, reject })
      this.next()
    })
  }

  private next() {
    while (this.queue.length) {
      const worker = this.idle.pop() ?? (this.workers.size < READERS ? this.spawn() : undefined)
      if (!worker) return
      clearTimeout(this.idleTimers.get(worker))
      this.idleTimers.delete(worker)
      const job = this.queue.shift()!
      this.running.set(worker, job)
      worker.ref()
      worker.postMessage(job.task)
    }
  }

  private spawn(): Worker {
    const worker = new Worker(new URL('./row-worker.ts', import.meta.url), { workerData: { dbFile: this.dbFile } })
    this.workers.add(worker)
    worker.on('message', (message: { result?: never; error?: { status: number; message: string } }) => {
      this.ready.add(worker)
      const job = this.running.get(worker)
      this.running.delete(worker)
      if (message.error) job?.reject(new HttpError(message.error.status, message.error.message))
      else job?.resolve(message.result!)
      worker.unref()
      // Working out a generation's index keys leaves the worker's heap the size of the snapshot: it is not kept waiting.
      if (job?.task.kind === 'keys') {
        void worker.terminate()
        return
      }
      this.idle.push(worker)
      this.idleTimers.set(worker, setTimeout(() => {
        // Out of the list first: until its thread has ended, a task given to it would fail.
        this.idle.splice(this.idle.indexOf(worker), 1)
        void worker.terminate()
      }, READER_IDLE_MS).unref())
      this.next()
    })
    worker.on('error', error => console.error('Stored row reader failed:', error))
    worker.on('exit', () => {
      this.workers.delete(worker)
      const index = this.idle.indexOf(worker)
      if (index >= 0) this.idle.splice(index, 1)
      clearTimeout(this.idleTimers.get(worker))
      this.idleTimers.delete(worker)
      const job = this.running.get(worker)
      this.running.delete(worker)
      job?.reject(new HttpError(500, '服务器内部错误'))
      // A worker that fails before finishing any task would fail again; reject instead of restarting in a loop.
      if (!this.ready.has(worker)) for (const queued of this.queue.splice(0)) queued.reject(new HttpError(500, '服务器内部错误'))
      if (!this.closed) this.next()
    })
    return worker
  }

  async close() {
    this.closed = true
    for (const job of this.queue.splice(0)) job.reject(new HttpError(503, '服务正在关闭'))
    await Promise.all([...this.workers].map(worker => worker.terminate()))
  }
}
